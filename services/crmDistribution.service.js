const mongoose = require("mongoose");
const Lead = require("../models/CrmLead");
const Distribution = require("../models/CrmDistribution");
const { asId, assertRequestId, CrmError, unassignedFilter, activeStaff, lockSriLankaRecipients } = require("./crm.service");
const { SRI_LANKA, deskFilter, deskOf, canAssignSriLankaLeads } = require("./crmDeskScope");
const { sourceSnapshots, summaryQueryOptions, invalidateLeadSnapshots } = require("./crmLeadSnapshots");

const limits = Object.freeze({ perAgent: 1000, total: 20_000 });
const available = desk => ({ ...unassignedFilter, ...deskFilter(desk), lastOutcome: null });
const distributionStaff = (desk = null) => activeStaff(false, desk);

function distributionDesk(principal, desk) {
  if (principal.adminRole === "owner" || desk === undefined) return deskOf(principal, desk);
  if (canAssignSriLankaLeads(principal, desk)) return desk;
  throw new CrmError(403, "Lead distribution permission required for this desk.");
}

function sources(desk) {
  return sourceSnapshots.read(desk, () => Lead.aggregate([
    { $match: available(desk) },
    { $group: { _id: { $ifNull: ["$source", ""] }, count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ], summaryQueryOptions));
}

function validate(input) {
  assertRequestId(input?.requestId);
  if (typeof input.source !== "string" || input.source.length > 100 ||
      !Array.isArray(input.agents) || input.agents.length === 0 || input.agents.length > 100) {
    throw new CrmError(400, "Select a valid source and at least one agent.");
  }
  const agents = input.agents.map(value => String(asId(value)));
  if (new Set(agents).size !== agents.length) throw new CrmError(400, "Select each agent once.");
  const max = Math.min(limits.total, agents.length * limits.perAgent);
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > max) {
    throw new CrmError(400, `Enter 1 to ${max.toLocaleString("en")} leads for the selected agents.`);
  }
  return agents;
}

async function assign(principal, input) {
  const agents = validate(input);
  const owner = asId(principal.id);
  const { source, quantity, requestId } = input;
  const desk = distributionDesk(principal, input.desk);
  const result = record => {
    if (String(record.owner) !== String(owner) || (record.crmDesk ?? null) !== desk || record.source !== source || record.quantity !== quantity ||
        record.agents.map(String).join() !== agents.join()) throw new CrmError(409, "This request already belongs to another distribution.");
    return { assigned: record.assigned, counts: record.counts };
  };
  try {
    const distribution = await mongoose.connection.transaction(async session => {
      const prior = await Distribution.findById(requestId).session(session).lean();
      if (prior) return result(prior);
      if (desk === SRI_LANKA) await lockSriLankaRecipients(agents.map(asId), session);
      else {
        const eligible = new Set((await distributionStaff(desk).session(session)).map(agent => String(agent._id)));
        if (agents.some(id => !eligible.has(id))) throw new CrmError(409, "Refresh the team and select active agents in this desk.");
      }
      const filter = { ...available(desk), ...(source && { source }) };
      // Use reserved stock first, then ordinary unassigned stock. Never take another agent's lead.
      const leads = await Lead.find(filter).sort({ manualDistributionOnly: -1, registeredAt: -1, createdAt: 1, _id: 1 })
        .select("_id").limit(quantity).session(session).lean();
      const allocations = agents.map(() => []);
      for (const [index, lead] of leads.entries()) allocations[index % agents.length].push(lead._id);
      const counts = allocations.map(ids => ids.length);
      const now = new Date();
      const updates = allocations.flatMap((ids, index) => ids.length ? [{ updateMany: {
        filter: { ...filter, _id: { $in: ids } },
        update: { $set: { assignedTo: asId(agents[index]), assignedAt: now }, $unset: { manualDistributionOnly: "" } },
      } }] : []);
      if (updates.length) {
        const updated = await Lead.bulkWrite(updates, { session });
        if (updated.modifiedCount !== leads.length) throw new CrmError(409, "Available leads changed. Try the distribution again.");
      }
      const record = { _id: requestId, owner, ...(desk && { crmDesk: desk }), source, quantity, agents, assigned: leads.length, counts };
      await Distribution.create([record], { session });
      return result(record);
    });
    if (distribution.assigned) invalidateLeadSnapshots(desk);
    return distribution;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const prior = await Distribution.findById(requestId).lean();
    if (!prior) throw error;
    return result(prior);
  }
}

module.exports = { assign, distributionDesk, distributionStaff, limits, sources, validate };

const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const { parsePhoneNumberFromString } = require("libphonenumber-js/max");
const { normalizeEmail } = require("../utils/registrationIdentity");
const Lead = require("../models/CrmLead");
const Staff = require("../models/AdminAccount");
const { rememberAgents } = require("./crmContactPrivacy");
const { activeStaff, asId, CrmError, ensureCrmIndexes, insertNew, staffFilter } = require("./crm.service");
const { SRI_LANKA, mainDesk } = require("./crmDeskScope");

function sriLankaPhone(value) {
  if (typeof value !== "string" || value.length > 50) return null;
  const phone = parsePhoneNumberFromString(value.trim().replace(/^00/, "+"), { defaultCountry: "LK", extract: false });
  return phone?.isPossible() ? phone.number : null;
}

async function deskAgents() {
  const staff = await activeStaff();
  const held = await Lead.aggregate([
    { $match: { ...mainDesk, assignedTo: { $in: staff.map(agent => agent._id) } } },
    { $group: { _id: "$assignedTo", total: { $sum: 1 } } },
  ]);
  const oldLeads = new Map(held.map(row => [String(row._id), row.total]));
  return staff.map(agent => ({
    id: String(agent._id), name: agent.fullName || agent.email, inDesk: agent.crmDesk === SRI_LANKA, oldLeads: oldLeads.get(String(agent._id)) ?? 0,
  }));
}

async function moveToDesk(agentId) {
  const id = asId(agentId);
  return mongoose.connection.transaction(async session => {
    const agent = await Staff.findOne({ ...staffFilter, _id: id }).select("crmDesk").session(session).lean();
    if (!agent) throw new CrmError(404, "Choose an active CRM agent.");
    const oldQueue = { ...mainDesk, assignedTo: id };
    const callCutoff = new Date(Date.now() - 45000);
    if (await Lead.exists({ ...oldQueue, "dialRequest.state": "pending",
      $or: [{ "dialRequest.startedAt": null }, { "dialRequest.startedAt": { $gte: callCutoff } }] }).session(session)) {
      throw new CrmError(409, "A call is starting on this agent’s old queue. Try again after the call.");
    }
    const { modifiedCount: released } = await Lead.updateMany(oldQueue, {
      $set: { assignedTo: null, assignmentPending: false, manualDistributionOnly: true },
      $unset: { dialRequest: "" },
      ...rememberAgents([id]),
    }, { session });
    if (agent.crmDesk !== SRI_LANKA || released) {
      await Staff.updateOne({ _id: id }, { $set: { crmDesk: SRI_LANKA }, $inc: { crmContactRevision: 1 } }, { session });
    }
    return { released };
  });
}

function newDeskLead(phone, agent, source, at, fields = {}) {
  return { leadId: "BDFX-" + randomUUID(), phone, crmDesk: SRI_LANKA, assignedTo: agent, source, assignedAt: at, ...fields };
}

const deskSources = { file: "Sri Lanka · Excel / CSV", whatsapp: "Sri Lanka · WhatsApp" };
async function importDeskLeads(agentId, rows, source = "file") {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) throw new CrmError(400, "Upload up to 100 lead rows per request.");
  if (!Object.hasOwn(deskSources, source)) throw new CrmError(400, "Choose a Sri Lanka lead source.");
  const id = asId(agentId);
  if (!await Staff.exists({ ...staffFilter, _id: id, crmDesk: SRI_LANKA })) throw new CrmError(409, "Choose an active Sri Lanka desk agent.");
  const at = new Date();
  const seen = new Set();
  const rejected = [];
  const operations = [];
  let repeated = 0;
  for (const [index, row] of rows.entries()) {
    const phone = sriLankaPhone(row?.phone);
    const line = Number.isSafeInteger(row?.row) && row.row > 0 ? row.row : index + 2;
    if (!phone) {
      rejected.push({ row: line, reason: "Enter a valid phone number in Sri Lanka local or international format." });
      continue;
    }
    const email = normalizeEmail(row?.email);
    if (row?.email && !email) {
      rejected.push({ row: line, reason: "Enter a valid email address or leave it blank." });
      continue;
    }
    if (seen.has(phone)) {
      repeated++;
      continue;
    }
    seen.add(phone);
    const name = typeof row.name === "string" ? row.name.trim().slice(0, 150) : "";
    const lastNote = typeof row.note === "string" ? row.note.trim().slice(0, 1500) : "";
    const optedOut = row.doNotCall === true;
    const fields = { name, email: email || "", lastNote, status: optedOut ? "closed" : "new",
      ...(optedOut && { lastOutcome: "do_not_call", assignedTo: null, assignedAt: null }) };
    operations.push({ updateOne: { filter: { phone },
      update: { $setOnInsert: newDeskLead(phone, id, deskSources[source], at, fields) }, upsert: true } });
  }
  const imported = operations.length ? await insertNew(Lead, operations) : 0;
  const phones = [...seen];
  const [assigned, otherDesk] = phones.length ? await Promise.all([
    Lead.countDocuments({ leadId: { $in: operations.map(item => item.updateOne.update.$setOnInsert.leadId) }, crmDesk: SRI_LANKA, assignedTo: id }),
    Lead.countDocuments({ phone: { $in: phones }, ...mainDesk }),
  ]) : [0, 0];
  return { imported, assigned, otherDesk, duplicates: repeated + operations.length - imported, rejected };
}

async function whatsappDeskLead(agent, value, at) {
  const phone = sriLankaPhone(value);
  if (!phone || !await Staff.exists({ ...staffFilter, _id: agent, crmDesk: SRI_LANKA })) return null;
  await ensureCrmIndexes(Lead);
  const fields = { name: "", status: "new" };
  const lead = await Lead.findOneAndUpdate({ phone }, { $setOnInsert: newDeskLead(phone, agent, deskSources.whatsapp, at, fields) },
    { upsert: true, new: true }).select("crmDesk assignedTo").lean().catch(error => {
    if (error.code !== 11000) throw error;
    return Lead.findOne({ phone }).select("crmDesk assignedTo").lean();
  });
  return lead?.crmDesk === SRI_LANKA && String(lead.assignedTo) === String(agent) ? lead : null;
}

async function bootstrapDesk() {
  const configuredId = process.env.BDFX_CRM_SRI_LANKA_AGENT_ID?.trim();
  const configuredName = process.env.BDFX_CRM_SRI_LANKA_AGENT_NAME?.trim();
  if (!configuredId && !configuredName) return;
  try {
    let agent = configuredId;
    if (!agent) {
      const matches = await Staff.find({ ...staffFilter, fullName: configuredName }).select("_id").limit(2).lean();
      if (matches.length !== 1) throw new CrmError(409, "The configured staff name must match one active CRM agent.");
      agent = matches[0]._id;
    }
    const result = await moveToDesk(agent);
    console.info("CRM Sri Lanka desk configured:", { released: result.released });
  } catch (error) {
    console.warn("CRM Sri Lanka desk setup pending:", error instanceof CrmError ? error.message : error.name);
  }
}

module.exports = { sriLankaPhone, deskAgents, moveToDesk, importDeskLeads, whatsappDeskLead, bootstrapDesk };

const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const { parsePhoneNumberFromString } = require("libphonenumber-js/max");
const { normalizeEmail } = require("../utils/registrationIdentity");
const Lead = require("../models/CrmLead");
const Staff = require("../models/AdminAccount");
const { rememberAgents } = require("./crmContactPrivacy");
const { activeStaff, asId, availableBank, CrmError, ensureCrmIndexes, insertNew, staffFilter } = require("./crm.service");
const { SRI_LANKA, mainDesk, deskOf } = require("./crmDeskScope");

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
  return { leadId: "BDFX-" + randomUUID(), phone, crmDesk: SRI_LANKA, assignedTo: agent, source, assignedAt: agent ? at : null, ...fields };
}

const deskSources = { file: "Sri Lanka · Excel / CSV", whatsapp: "Sri Lanka · WhatsApp" };
async function importDeskLeads(agentId, rows, source = "file") {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 1000) throw new CrmError(400, "Upload up to 1,000 Sri Lanka lead rows per request.");
  if (!Object.hasOwn(deskSources, source)) throw new CrmError(400, "Choose a Sri Lanka lead source.");
  const id = agentId === null ? null : asId(agentId);
  if (id && !await Staff.exists({ ...staffFilter, _id: id, crmDesk: SRI_LANKA })) throw new CrmError(409, "Choose an active Sri Lanka desk agent.");
  const at = new Date();
  const seen = new Set();
  const rejected = [];
  const operations = [];
  const openPhones = [];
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
    if (!optedOut) openPhones.push(phone);
    const fields = { name, email: email || "", lastNote, status: optedOut ? "closed" : "new",
      ...(optedOut && { lastOutcome: "do_not_call", assignedTo: null, assignedAt: null }) };
    operations.push({ updateOne: { filter: { phone }, upsert: true, timestamps: false,
      update: { $setOnInsert: newDeskLead(phone, id, deskSources[source], at, { ...fields, createdAt: at, updatedAt: at }) } } });
  }
  // An untouched, unassigned contact in the supplied list can move without replacing its CRM record.
  // Main-desk assignments, registrations and worked contacts must remain assigned as they are.
  const { modifiedCount: moved } = openPhones.length ? await Lead.updateMany({
    ...mainDesk, phone: { $in: openPhones }, assignedTo: null, assignmentPending: { $ne: true },
    status: "new", lastOutcome: null, followUpAt: null, clientId: null, registrationUserId: null,
    registeredAt: null, accountOpened: { $ne: true }, "dialRequest.state": { $ne: "pending" },
  }, { $set: { crmDesk: SRI_LANKA, manualDistributionOnly: false, assignedTo: id, assignedAt: id ? at : null } }) : { modifiedCount: 0 };
  const imported = operations.length ? await insertNew(Lead, operations) : 0;
  const phones = [...seen];
  const [assigned, otherDesk] = phones.length ? await Promise.all([
    id ? Lead.countDocuments({ leadId: { $in: operations.map(item => item.updateOne.update.$setOnInsert.leadId) }, crmDesk: SRI_LANKA, assignedTo: id }) : 0,
    Lead.countDocuments({ phone: { $in: phones }, ...mainDesk }),
  ]) : [0, 0];
  return { imported, moved, assigned: assigned + (id ? moved : 0), otherDesk, duplicates: repeated + operations.length - imported - moved, rejected };
}

function availableSriLankaLeads() {
  return Lead.countDocuments({ ...availableBank(SRI_LANKA), lastOutcome: null });
}

async function dialableVoigerLead(principal, leadId) {
  if (deskOf(principal) !== SRI_LANKA || !principal.permissions?.includes("crm")) {
    throw new CrmError(403, "Voiger calling is available to Sri Lanka CRM agents.");
  }
  const lead = await Lead.findOne({
    _id: asId(leadId), crmDesk: SRI_LANKA, assignedTo: asId(principal.id), status: { $ne: "closed" },
    lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] },
  }).select("phone").lean();
  if (!lead) throw new CrmError(404, "No callable Sri Lanka lead is assigned to you with that ID.");
  return { phone: lead.phone };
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

module.exports = { sriLankaPhone, deskAgents, moveToDesk, importDeskLeads, availableSriLankaLeads, dialableVoigerLead, whatsappDeskLead };

const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const { parsePhoneNumberFromString } = require("libphonenumber-js/max");
const { normalizeEmail } = require("../utils/registrationIdentity");
const Lead = require("../models/CrmLead");
const Staff = require("../models/AdminAccount");
const { rememberAgents } = require("./crmContactPrivacy");
const { activeStaff, asId, availableBank, CrmError, dubaiDay, ensureCrmIndexes, insertNew, staffFilter } = require("./crm.service");
const { SRI_LANKA, countryDesks, mainDesk, deskOf } = require("./crmDeskScope");
const { invalidateLeadSnapshots } = require("./crmLeadSnapshots");
const { callingMembershipChange } = require("./crmTargetRoster");

function deskPhone(value, desk) {
  if (typeof value !== "string" || value.length > 50) return null;
  const country = countryDesks[desk].phoneCountry;
  const phone = parsePhoneNumberFromString(value.trim().replace(/^00/, "+"), { defaultCountry: country, extract: false });
  return phone?.isPossible() && (desk === SRI_LANKA || phone.country === country) ? phone.number : null;
}

async function deskAgents(desk, { includeOtherDesks = true } = {}) {
  const staff = await activeStaff(false, includeOtherDesks ? undefined : desk);
  const held = includeOtherDesks ? await Lead.aggregate([
    { $match: { crmDesk: { $ne: desk }, assignedTo: { $in: staff.map(agent => agent._id) } } },
    { $group: { _id: "$assignedTo", total: { $sum: 1 } } },
  ]) : [];
  const oldLeads = new Map(held.map(row => [String(row._id), row.total]));
  return staff.map(agent => ({
    id: String(agent._id), name: agent.fullName || agent.email, inDesk: agent.crmDesk === desk, oldLeads: oldLeads.get(String(agent._id)) ?? 0,
  }));
}

async function moveToDesk(agentId, desk) {
  const id = asId(agentId);
  return mongoose.connection.transaction(async session => {
    const agent = await Staff.findOne({ ...staffFilter, _id: id })
      .select("crmDesk permissions enabled archivedAt createdAt crmTargets crmCallingMemberships").session(session).lean();
    if (!agent) throw new CrmError(404, "Choose an active CRM agent.");
    const oldQueue = { crmDesk: { $ne: desk }, assignedTo: id };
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
    if (agent.crmDesk !== desk || released) {
      const windows = callingMembershipChange(agent, { ...agent, crmDesk: desk }, dubaiDay().day);
      const changes = { crmDesk: desk, ...(windows && { crmCallingMemberships: windows }) };
      await Staff.updateOne({ _id: id }, { $set: changes, $inc: { crmContactRevision: 1 } }, { session });
    }
    return { released };
  });
}

function newDeskLead(desk, phone, agent, source, at, fields = {}) {
  return { leadId: "BDFX-" + randomUUID(), phone, crmDesk: desk, assignedTo: agent, source, assignedAt: agent ? at : null, ...fields };
}

const deskSources = { file: "Excel / CSV", whatsapp: "WhatsApp" };
async function importDeskLeads(desk, agentId, rows, source = "file", { moveIndiaLeads = true } = {}) {
  const deskName = countryDesks[desk].name;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 1000) throw new CrmError(400, "Upload up to 1,000 " + deskName + " lead rows per request.");
  if (!Object.hasOwn(deskSources, source)) throw new CrmError(400, "Choose a " + deskName + " lead source.");
  const id = agentId === null ? null : asId(agentId);
  if (id && !await Staff.exists({ ...staffFilter, _id: id, crmDesk: desk })) throw new CrmError(409, "Choose an active " + deskName + " desk agent.");
  const at = new Date();
  const seen = new Set();
  const rejected = [];
  const operations = [];
  const openPhones = [];
  let repeated = 0;
  for (const [index, row] of rows.entries()) {
    const phone = deskPhone(row?.phone, desk);
    const line = Number.isSafeInteger(row?.row) && row.row > 0 ? row.row : index + 2;
    if (!phone) {
      rejected.push({ row: line, reason: "Enter a valid " + deskName + " phone number in local or international format." });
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
      update: { $setOnInsert: newDeskLead(desk, phone, id, deskName + " · " + deskSources[source], at, { ...fields, createdAt: at, updatedAt: at }) } } });
  }
  // An untouched, unassigned contact in the supplied list can move without replacing its CRM record.
  // Main-desk assignments, registrations and worked contacts must remain assigned as they are.
  try {
    const { modifiedCount: moved } = moveIndiaLeads && openPhones.length ? await Lead.updateMany({
      ...mainDesk, phone: { $in: openPhones }, assignedTo: null, assignmentPending: { $ne: true },
      status: "new", lastOutcome: null, followUpAt: null, clientId: null, registrationUserId: null,
      registeredAt: null, accountOpened: { $ne: true }, "dialRequest.state": { $ne: "pending" },
    }, { $set: { crmDesk: desk, manualDistributionOnly: false, assignedTo: id, assignedAt: id ? at : null } }) : { modifiedCount: 0 };
    if (moved) {
      invalidateLeadSnapshots(null);
      invalidateLeadSnapshots(desk);
    }
    const imported = operations.length ? await insertNew(Lead, operations) : 0;
    if (imported) invalidateLeadSnapshots(desk);
    const phones = [...seen];
    const [assigned, otherDesk] = phones.length ? await Promise.all([
      id ? Lead.countDocuments({ leadId: { $in: operations.map(item => item.updateOne.update.$setOnInsert.leadId) }, crmDesk: desk, assignedTo: id }) : 0,
      Lead.countDocuments({ phone: { $in: phones }, crmDesk: { $ne: desk } }),
    ]) : [0, 0];
    return { imported, moved, assigned: assigned + (id ? moved : 0), otherDesk, duplicates: repeated + operations.length - imported - moved, rejected };
  } catch (error) {
    const message = typeof error?.message === "string" ? error.message : "";
    const storage = message.match(/(?:using\s+)(\d+(?:\.\d+)?\s+(?:MB|GB)\s+of\s+\d+(?:\.\d+)?\s+(?:MB|GB))\b/i);
    if (/space quota|out of disk space|blocked due to .*storage/i.test(message)) {
      console.warn("CRM country import reached the database storage limit", storage?.[1] ?? "");
      throw new CrmError(503, "The CRM database reached its storage limit. Previously saved leads are available in the Data Bank.");
    }
    if (Number.isInteger(error?.code)) console.warn("CRM country import database error code:", error.code);
    throw error;
  }
}

function availableDeskLeads(desk) {
  return Lead.countDocuments({ ...availableBank(desk), lastOutcome: null });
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
  const phone = deskPhone(value, SRI_LANKA);
  if (!phone || !await Staff.exists({ ...staffFilter, _id: agent, crmDesk: SRI_LANKA })) return null;
  await ensureCrmIndexes(Lead);
  const fields = { name: "", status: "new" };
  const lead = await Lead.findOneAndUpdate({ phone }, { $setOnInsert: newDeskLead(SRI_LANKA, phone, agent, "Sri Lanka · WhatsApp", at, fields) },
    { upsert: true, new: true }).select("crmDesk assignedTo").lean().catch(error => {
    if (error.code !== 11000) throw error;
    return Lead.findOne({ phone }).select("crmDesk assignedTo").lean();
  });
  return lead?.crmDesk === SRI_LANKA && String(lead.assignedTo) === String(agent) ? lead : null;
}

module.exports = { deskPhone, deskAgents, moveToDesk, importDeskLeads, availableDeskLeads, dialableVoigerLead, whatsappDeskLead };

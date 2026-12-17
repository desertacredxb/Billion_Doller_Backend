const { formerAgents, rememberAgents, invalidateAgents, privateContactsEnabled } = require("./crmContactPrivacy");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const User = require("../models/User");
const Lead = require("../models/CrmLead");
const { registrationLead } = require("./crmRegistrationIntake.service");
const Account = require("../models/account.model");
const { asId, activeStaff, CrmError, pageNumber, searchFilter, formatLead, transferableLead } = require("./crm.service");
const { SRI_LANKA, countryDesks, isCountryDesk, mainDesk, deskOf, deskFilter } = require("./crmDeskScope");

const idOf = value => value == null ? null : String(value);
const binding = ids => ({ $or: [{ registrationUserId: { $in: ids } }, { clientId: { $in: ids } }] });
function associated(lead) {
  if (lead.clientId && lead.registrationUserId && String(lead.clientId) !== String(lead.registrationUserId)) return null;
  return idOf(lead.registrationUserId || lead.clientId);
}

const agentOption = a => ({ id: String(a._id), name: a.fullName || a.email });

async function listLeads(query, desk = null, principal) {
  const page = pageNumber(query.page), limit = 25;
  const privatePhones = privateContactsEnabled(principal) || (desk === SRI_LANKA && principal?.adminRole === "manager");
  const filter = { ...transferableLead, ...deskFilter(desk), ...searchFilter(query.search, undefined, principal, privatePhones) };
  if (query.agent === "unassigned") filter.assignedTo = null;
  else if (query.agent) filter.assignedTo = asId(query.agent);
  const [leads, total, staff] = await Promise.all([
    Lead.find(filter).select("leadId contactName registrationName name phone assignedTo")
      .sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Lead.countDocuments(filter), activeStaff(false, desk),
  ]);
  return { rows: leads.map(l => ({ id: String(l._id), leadId: l.leadId, name: l.contactName || l.registrationName || l.name,
    phone: l.phone, assignedTo: idOf(l.assignedTo) })), total, page, limit, agents: staff.map(agentOption), ...(desk && { desk }) };
}

async function options(ids) {
  if (typeof ids !== "string" || ids.split(",").length > 100) throw new CrmError(400, "Select up to 100 users.");
  const keys = ids.split(",").filter(Boolean).map(asId);
  const [users, leads, staff] = await Promise.all([
    User.find({ _id: { $in: keys } }).select("_id +crmAssignedAgent").lean(),
    Lead.find({ ...mainDesk, ...binding(keys) }).select("clientId registrationUserId assignedTo").lean(),
    activeStaff(true),
  ]);
  const assignments = Object.fromEntries(users.map(u => [String(u._id), idOf(u.crmAssignedAgent)]));
  for (const lead of leads) {
    const key = associated(lead);
    if (key && key in assignments && !assignments[key]) assignments[key] = idOf(lead.assignedTo);
  }
  return { assignments, agents: staff.map(agentOption) };
}

async function assign(userId, body) {
  const id = asId(userId), agent = asId(body?.agent);
  if (!Object.hasOwn(body || {}, "previous")) throw new CrmError(400, "Refresh the assignment first.");
  const previous = body.previous === null ? null : String(asId(body.previous));
  if (!(await activeStaff(true)).some(a => String(a._id) === String(agent))) throw new CrmError(400, "Select an active CRM agent with a dialer.");
  return mongoose.connection.transaction(async session => {
    const user = await User.findById(id).select("fullName email phone isVerified residenceCountry country nationality phoneVerifiedAt emailVerifiedAt createdAt +crmAssignedAgent").session(session).lean();
    if (!user) throw new CrmError(404, "User not found.");
    const matches = await Lead.find(binding([id])).select("clientId registrationUserId assignedTo dialRequest crmDesk").limit(2).session(session).lean();
    const countryLead = matches.find(lead => isCountryDesk(lead.crmDesk));
    if (countryLead) throw new CrmError(409, "This contact belongs to the " + countryDesks[countryLead.crmDesk].name + " desk.");
    if (matches.length > 1 || matches.some(lead => associated(lead) !== String(id))) throw new CrmError(409, "Conflicting CRM links require owner review.");
    let lead = matches[0];
    const current = idOf(user.crmAssignedAgent || lead?.assignedTo);
    if (current !== previous && current !== String(agent)) throw new CrmError(409, "Assignment changed. Reload and choose again.");
    // A verified registration can be assigned before the next automatic CRM intake.
    const registration = !lead && user.isVerified && registrationLead(user);
    if (registration) {
      const opened = await Account.exists({ user: id, accountType: "LIVE", userType: { $ne: "ADMIN" } }).session(session);
      lead = await Lead.findOneAndUpdate({ ...mainDesk, phone: registration.phone,
        registrationUserId: { $in: [null, id] }, clientId: { $in: [null, id] } }, {
        $setOnInsert: { leadId: "BDFX-" + randomUUID(), phone: registration.phone, name: registration.name || "", source: "Website registration", email: registration.email || "" },
        $set: { registrationUserId: id, registeredAt: registration.registeredAt, registrationName: registration.name || "", accountOpened: !!opened },
      }, { session, upsert: true, new: true }).select("assignedTo dialRequest").lean();
    }
    const former = formerAgents([user.crmAssignedAgent, lead?.assignedTo], agent);
    if (lead && idOf(lead.assignedTo) !== String(agent)) {
      const now = new Date();
      if (lead.dialRequest?.state === "pending" && (!lead.dialRequest.startedAt || +lead.dialRequest.startedAt >= +now - 45000)) throw new CrmError(409, "A call is starting. Retry after the call.");
      await Lead.updateOne({ ...mainDesk, _id: lead._id }, { $set: { assignedTo: agent, assignedAt: now, assignmentPending: false }, ...rememberAgents(former), $unset: { dialRequest: "" } }, { session });
    }
    await User.updateOne({ _id: id }, { $set: { crmAssignedAgent: agent }, ...rememberAgents(former) }, { session, timestamps: false });
    await invalidateAgents(former, session);
    return { assignedTo: String(agent) };
  }).catch(error => {
    if (error.code === 11000) throw new CrmError(409, "The CRM contact changed or belongs to another registration. Reload the assignment.");
    throw error;
  });
}

async function transfer(principal, leadId, body) {
  const { transferLead } = require("./crm.service");
  return mongoose.connection.transaction(async session => {
    const result = await transferLead(principal, leadId, body, new Date(), session);
    // Country desk handovers are limited to the CRM lead and its call history.
    if (body.desk === SRI_LANKA) return result;
    const lead = await Lead.findById(leadId).select("clientId registrationUserId").session(session).lean();
    const id = lead && associated(lead);
    if (id) {
      const user = await User.findById(id).select("+crmAssignedAgent").session(session).lean();
      const former = formerAgents([body.previous, user?.crmAssignedAgent], result.assignedTo);
      await User.updateOne({ _id: id }, { $set: { crmAssignedAgent: result.assignedTo }, ...rememberAgents(former) }, { session, timestamps: false });
      await invalidateAgents(former.filter(agent => agent !== String(body.previous)), session);
    }
    return result;
  });
}

async function mine(principal, query) {
  if (principal.adminRole !== "manager" || !principal.permissions?.includes("crm")) throw new CrmError(403, "Staff CRM access required.");
  const page = pageNumber(query.page), limit = 25;
  if (deskOf(principal)) return { rows: [], total: 0, page, limit };
  const filter = { crmAssignedAgent: asId(principal.id), ...searchFilter(query.search, ["fullName", "email", "phone"], principal) };
  const [rows, total] = await Promise.all([
    User.find(filter).select("fullName email phone").sort({ fullName: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    User.countDocuments(filter),
  ]);
  const linked = rows.length ? await Lead.find({
    assignedTo: filter.crmAssignedAgent, ...binding(rows.map(user => user._id)),
  }).select("clientId registrationUserId contactName registrationName name leadId phone email source assignedTo assignedAt assignmentPending originalAgent status followUpAt lastOutcome lastNote registeredAt accountOpened").lean() : [];
  const byUser = new Map();
  for (const lead of linked) {
    const key = associated(lead);
    if (key) byUser.set(key, byUser.has(key) ? null : formatLead(lead));
  }
  return { rows: rows.map(u => {
    const key = String(u._id);
    const lead = byUser.get(key) || null;
    return { id: key, name: u.fullName, email: u.email, phone: lead?.phone || u.phone, lead,
      canAddMobile: privateContactsEnabled(principal) && !u.phone?.trim() && !byUser.has(key) };
  }), total, page, limit };
}

module.exports = { options, assign, transfer, mine, listLeads, binding, associated };

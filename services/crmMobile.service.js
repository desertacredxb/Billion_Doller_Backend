const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const AuditLog = require("../models/AuditLog");
const Lead = require("../models/CrmLead");
const User = require("../models/User");
const Account = require("../models/account.model");
const identity = require("../utils/registrationIdentity");
const { isUae } = require("../utils/veriffPolicy");
const { privateContactsEnabled } = require("./crmContactPrivacy");
const { CrmError, asId, ensureCrmIndexes, formatLead } = require("./crm.service");
const { associated, binding } = require("./crmClientAssignment");
const { deskPhone } = require("./crmCountryDesk.service");
const { deskOf, deskFilter, isCountryDesk } = require("./crmDeskScope");

const blank = { $in: [null, /^\s*$/] };
const openForEdit = now => ({ $or: [
  { "dialRequest.state": { $ne: "pending" } },
  { "dialRequest.startedAt": { $lt: new Date(+now - 45_000) } },
] });

function staffCanAdd(actor) {
  return privateContactsEnabled(actor) && actor.permissions?.includes("crm");
}

function parseMobile(value, desk) {
  const input = typeof value === "string" && value.length <= 50 ? value.trim() : "";
  const phone = /^(?:\+|00)/.test(input) && (desk ? deskPhone(input, desk) : identity.normalizePhone(input));
  if (!phone) throw new CrmError(400, "Enter a valid mobile number with its country code.");
  if (phone.startsWith("+971")) throw new CrmError(409, "UAE numbers are excluded from CRM calling.");
  return phone;
}

async function assertAvailable(phone, clientId, session) {
  const other = await User.exists({ ...(clientId && { _id: { $ne: clientId } }),
    phone: { $in: [identity.phonePattern(phone), identity.legacyNationalPattern(phone)] },
  }).session(session);
  if (other) throw new CrmError(409, "This mobile is already in use. Ask the owner to review the CRM record.");
}

async function saveWithAudit(actor, requestId, save) {
  await ensureCrmIndexes(Lead);
  return mongoose.connection.transaction(async session => {
    const now = new Date();
    const { lead, correction } = await save(session, now);
    await AuditLog.create([{
      requestId: requestId || randomUUID(),
      actorId: actor.id,
      actorEmail: actor.email,
      actorName: actor.fullName,
      event: correction ? "crm:mobile-corrected" : "crm:mobile-added",
      details: { changedFields: ["phone"] },
      targetId: String(lead._id),
      resource: "/api/crm",
      method: "PATCH",
      statusCode: 200,
      occurredAt: now,
    }], { session });
    return lead;
  }).catch(error => {
    if (error.code === 11000) throw new CrmError(409, "The mobile or CRM record is already in use. Reload the record.");
    throw error;
  });
}

async function updateLeadMobile(actor, id, body, requestId) {
  const owner = actor.adminRole === "owner";
  if (!owner && !staffCanAdd(actor)) throw new CrmError(403, "CRM mobile editing is unavailable.");
  const scope = { _id: asId(id), ...(owner ? {} : {
    ...deskFilter(deskOf(actor)), assignedTo: asId(actor.id), assignmentPending: { $ne: true },
  }) };
  const lead = await saveWithAudit(actor, requestId, async (session, now) => {
    const row = await Lead.findOne(scope).select("phone crmDesk clientId registrationUserId").session(session).lean();
    if (!row) throw new CrmError(404, "CRM lead not found.");
    if (row.clientId && row.registrationUserId && !associated(row)) throw new CrmError(409, "Conflicting CRM links require owner review.");
    const previous = row.phone?.trim() ? row.phone : null;
    if (!owner && previous) throw new CrmError(409, "This lead already has a mobile. Only the owner can change it.");
    if (owner && body?.previous !== previous) throw new CrmError(409, "The mobile changed. Reload the CRM record.");
    const client = associated(row);
    if (!owner && client && await User.exists({ _id: client, phone: { $exists: true, $nin: blank.$in } }).session(session)) {
      throw new CrmError(409, "This client already has a mobile. Ask the owner to review the CRM record.");
    }
    const phone = parseMobile(body?.phone, isCountryDesk(row.crmDesk) ? row.crmDesk : null);
    await assertAvailable(phone, client, session);
    const lead = await Lead.findOneAndUpdate({
      ...scope, phone: previous || blank, ...openForEdit(now),
    }, { $set: { phone } }, { new: true, runValidators: true, session }).select("phone").lean();
    if (!lead) throw new CrmError(409, "The record changed or a call is starting. Reload the CRM record.");
    return { lead, correction: !!previous };
  });
  return { phone: lead.phone };
}

async function addAssignedUserMobile(actor, userId, value, requestId) {
  if (!staffCanAdd(actor) || deskOf(actor)) throw new CrmError(403, "This CRM user is outside your assigned desk.");
  const id = asId(userId);
  const agent = asId(actor.id);
  const phone = parseMobile(value, null);
  const lead = await saveWithAudit(actor, requestId, async (session, now) => {
    const scope = { _id: id, crmAssignedAgent: agent, phone: blank };
    // Lock the assignment while creating its CRM lead. Portal identity and OTP fields stay separate.
    const user = await User.findOneAndUpdate(scope, { $inc: { crmMobileRevision: 1 } },
      { session, timestamps: false }).select("fullName email country residenceCountry nationality").lean();
    if (!user) throw new CrmError(409, "The user is outside your assignments or already has a mobile.");
    if ([user.country, user.residenceCountry, user.nationality].some(isUae)) throw new CrmError(409, "UAE contacts are excluded from CRM calling.");
    if (await Lead.exists(binding([id])).session(session)) throw new CrmError(409, "This user already has a CRM lead. Reload the record.");
    await assertAvailable(phone, id, session);
    const opened = await Account.exists({ user: id, accountType: "LIVE", userType: { $ne: "ADMIN" } }).session(session);
    const [lead] = await Lead.create([{
      leadId: "BDFX-client-" + id, phone,
      name: (user.fullName || "").slice(0, 150),
      email: identity.normalizeEmail(user.email) || "",
      source: "Assigned CRM user", clientId: id, assignedTo: agent, assignedAt: now, accountOpened: !!opened,
    }], { session });
    return { lead, correction: false };
  });
  return { lead: formatLead(lead) };
}

module.exports = { updateLeadMobile, addAssignedUserMobile };

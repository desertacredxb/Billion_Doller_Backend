const { randomUUID } = require("node:crypto");
const identity = require("../utils/registrationIdentity");
const { isUae } = require("../utils/veriffPolicy");
const User = require("../models/User");
const Lead = require("../models/CrmLead");
const Staff = require("../models/AdminAccount");
const indiaVoice = require("./crmIndiaVoice.service");
const { CrmError, asId, assertRequestId, staffFilter, contactable, bankFilter, ensureCrmIndexes } = require("./crm.service");

async function claimDialPadNumber(phone, assignedTo, request, available) {
  const unavailable = () => new CrmError(409, "This number is unavailable for calling from your CRM account.");
  // A client can already have an assigned agent before registration intake creates their lead.
  const matches = await User.find({ phone: { $in: [identity.phonePattern(phone), identity.legacyNationalPattern(phone)] } })
    .select("+crmAssignedAgent +crmFormerAgents country residenceCountry nationality").lean();
  if (matches.some(user => (user.crmAssignedAgent && String(user.crmAssignedAgent) !== String(assignedTo)) ||
    (String(user.crmAssignedAgent) !== String(assignedTo) && user.crmFormerAgents?.some(agent => String(agent) === String(assignedTo))) ||
    [user.country, user.residenceCountry, user.nationality].some(isUae))) throw unavailable();

  await ensureCrmIndexes(Lead);
  try {
    // The unique phone index arbitrates simultaneous imports, assignments and dial-pad calls.
    // The claim and first call reservation are one write, so another agent can never take the number in between.
    const lead = await Lead.findOneAndUpdate({
      phone, ...bankFilter, assignmentPending: { $ne: true }, crmFormerAgents: { $ne: assignedTo },
      lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] }, ...available,
    }, {
      $set: { assignedTo, assignedAt: request.startedAt, assignmentPending: false, dialRequest: request },
      $setOnInsert: { leadId: "BDFX-" + randomUUID(), phone, source: "CRM dial pad", status: "new" },
    }, { upsert: true, new: true }).select("phone").lean();
    return { phone: lead.phone };
  } catch (error) {
    if (error.code === 11000 && (error.keyPattern?.phone || error.keyValue?.phone)) throw unavailable();
    throw error;
  }
}

async function dialNumber(principal, value, key, browserUser) {
  if (typeof browserUser !== "string" || !browserUser) throw new CrmError(400, "Connect your assigned CRM headset.");
  const phone = typeof value === "string" && value.length <= 50 && identity.normalizePhone(value);
  if (!phone) throw new CrmError(400, "Enter a valid phone number with country code.");
  if (phone.startsWith("+971")) throw new CrmError(409, "UAE numbers are excluded from CRM calling.");
  return startDial(principal, { phone }, key, browserUser);
}

async function dial(principal, leadId, key, browserUser) {
  return startDial(principal, { _id: asId(leadId) }, key, browserUser);
}

async function startDial(principal, target, key, browserUser) {
  assertRequestId(key);
  const assignedTo = asId(principal.id);
  const agent = await Staff.findOne({ ...staffFilter, _id: assignedTo }).select("crmIndiaVoiceDeskphone crmIndiaVoiceAgentNumber crmIndiaVoiceSipUser").lean();
  const provider = "9ance";
  if (!agent?.crmIndiaVoiceDeskphone || !agent.crmIndiaVoiceAgentNumber) throw new CrmError(409, "9ance line pending. Your owner can link your assigned line in the CRM.");
  if (!indiaVoice.configured()) throw new CrmError(503, "9ance calling is awaiting provider setup.");
  const browserCall = browserUser !== undefined;
  if (browserCall && (!agent.crmIndiaVoiceSipUser || agent.crmIndiaVoiceSipUser !== browserUser)) {
    throw new CrmError(409, "Refresh the CRM and connect your assigned 9ance headset.");
  }
  if (!browserCall && agent.crmIndiaVoiceSipUser) {
    throw new CrmError(409, "Use the headset in the CRM to call from this account.");
  }
  const now = new Date();
  const request = { key, state: "pending", startedAt: now, provider };
  const available = { "dialRequest.key": { $ne: key }, $or: [
    { "dialRequest.state": { $ne: "pending" } },
    { "dialRequest.startedAt": { $lt: new Date(+now - 45_000) } },
  ] };
  const lead = await Lead.findOneAndUpdate({
    ...target, assignedTo, status: { $ne: "closed" }, ...contactable,
    ...(target.phone && { lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] } }), ...available,
  }, { $set: { dialRequest: request } }, { new: true }).lean();
  if (!lead) {
    const current = await Lead.findOne({ ...target, assignedTo }).select("dialRequest status lastOutcome").lean();
    if (!current && target.phone) return claimDialPadNumber(target.phone, assignedTo, request, available);
    if (!current) throw new CrmError(404, "Assigned lead not found.");
    if (target.phone && current.lastOutcome === "number_not_in_use") throw new CrmError(409, "This number is marked as not in use.");
    if (current.lastOutcome === "do_not_call") throw new CrmError(409, "This lead is marked Do not call back.");
    if (current.status === "closed") throw new CrmError(409, "This lead is closed.");
    if (browserCall && current.dialRequest?.key === key) throw new CrmError(409, "This call was already requested.");
    if (current.dialRequest?.key === key) {
      if (current.dialRequest.provider !== provider) throw new CrmError(409, "This previous call was already requested.");
      return { state: current.dialRequest.state, mode: "live", provider };
    }
    throw new CrmError(409, "A call request is already in progress for this lead.");
  }
  // Only the browser sends the SIP INVITE. A retry must never create a second call.
  if (browserCall) return { phone: lead.phone };
  let state = "unconfirmed";
  let callId;
  try {
    const result = await indiaVoice.requestCall(lead.phone, agent);
    state = result.state;
    callId = result.callId;
  } catch {
    // A timed-out response may have initiated a call. Never resend it automatically.
  }
  await Lead.updateOne({ ...target, assignedTo, "dialRequest.key": key }, {
    $set: { "dialRequest.state": state, ...(callId ? { "dialRequest.callId": callId } : {}) },
  });
  return { state, mode: "live", provider };
}

module.exports = { dial, dialNumber };

const { randomUUID } = require("node:crypto");
const identity = require("../utils/registrationIdentity");
const { isUae } = require("../utils/veriffPolicy");
const User = require("../models/User");
const Lead = require("../models/CrmLead");
const Staff = require("../models/AdminAccount");
const indiaVoice = require("./crmIndiaVoice.service");
const { CrmError, asId, assertRequestId, staffFilter, contactable, bankFilter, ensureCrmIndexes } = require("./crm.service");
const { countryDesks, mainDesk, deskOf } = require("./crmDeskScope");
const { privateContactsEnabled } = require("./crmContactPrivacy");

async function claimDialPadNumber(phone, assignedTo, request, available) {
  // A client can already have an assigned agent before registration intake creates their lead.
  const matches = await User.find({ phone: { $in: [identity.phonePattern(phone), identity.legacyNationalPattern(phone)] } })
    .select("+crmAssignedAgent +crmFormerAgents country residenceCountry nationality").lean();
  if (matches.some(user => [user.country, user.residenceCountry, user.nationality].some(isUae))) {
    throw new CrmError(409, "UAE contacts are excluded from CRM calling.");
  }
  const owners = [...new Set(matches.map(user => user.crmAssignedAgent).filter(Boolean).map(String))];
  const former = matches.some(user => user.crmFormerAgents?.some(agent => String(agent) === String(assignedTo)));
  // Keep existing registered ownership even if the website intake has not created a lead yet.
  const recipient = owners.length === 1 ? asId(owners[0]) : !owners.length && !former ? assignedTo : null;
  const assignment = recipient ? { assignedTo: recipient, assignedAt: request.startedAt } : { manualDistributionOnly: true };

  await ensureCrmIndexes(Lead);
  try {
    // The unique phone index arbitrates simultaneous imports, assignments and dial-pad calls.
    // The claim and first call reservation are one write, so another agent can never take the number in between.
    const lead = await Lead.findOneAndUpdate({
      phone, ...bankFilter, assignmentPending: { $ne: true }, crmFormerAgents: { $ne: assignedTo },
      lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] }, ...available,
    }, {
      $set: { ...assignment, assignmentPending: false, dialRequest: request },
      $setOnInsert: { leadId: "BDFX-" + randomUUID(), phone, source: "CRM dial pad", status: "new" },
    }, { upsert: true, new: true }).select("phone").lean();
    return { phone: lead.phone };
  } catch (error) {
    if (error.code !== 11000 || !(error.keyPattern?.phone || error.keyValue?.phone)) throw error;
  }
  // A typed number may be called without taking its lead or gaining access to its contact record.
  const existing = await Lead.findOneAndUpdate({
    ...mainDesk, phone, status: { $ne: "closed" }, lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] }, ...available,
  }, { $set: { dialRequest: request } }, { new: true }).select("_id").lean();
  if (existing) return { phone };
  const record = await Lead.findOne({ ...mainDesk, phone }).select("status lastOutcome").lean();
  if (record?.status === "closed" || ["do_not_call", "number_not_in_use"].includes(record?.lastOutcome)) {
    throw new CrmError(409, "This number is closed or marked not to call.");
  }
  throw new CrmError(409, "A call to this number was just requested. Wait a moment before retrying.");
}

async function dialNumber(principal, value, key, browserUser) {
  if (privateContactsEnabled(principal)) throw new CrmError(403, "Call from an assigned CRM record.");
  if (typeof browserUser !== "string" || !browserUser) throw new CrmError(400, "Connect your assigned CRM headset.");
  const entered = typeof value === "string" && value.length <= 50 ? value.trim() : "";
  const digits = entered.replace(/[\s().-]/g, "");
  const phone = identity.normalizePhone(/^0?[6-9]\d{9}$/.test(digits) ? "+91" + digits.slice(-10) : entered);
  if (!phone) throw new CrmError(400, "Enter a valid Indian mobile number or include the country code.");
  if (phone.startsWith("+971")) throw new CrmError(409, "UAE numbers are excluded from CRM calling.");
  return startDial(principal, { phone }, key, browserUser);
}

async function dial(principal, leadId, key, browserUser) {
  return startDial(principal, { _id: asId(leadId) }, key, browserUser);
}

async function startDial(principal, target, key, browserUser) {
  assertRequestId(key);
  const privateContacts = privateContactsEnabled(principal);
  if (privateContacts && (browserUser !== undefined || !principal.permissions?.includes("crm"))) {
    throw new CrmError(403, "Call from an assigned CRM record.");
  }
  const desk = deskOf(principal);
  if (desk) throw new CrmError(409, "Use your " + countryDesks[desk].name + " desk dialer to call.");
  const assignedTo = asId(principal.id);
  const agent = await Staff.findOne({ ...staffFilter, ...mainDesk, _id: assignedTo }).select("crmIndiaVoiceDeskphone crmIndiaVoiceAgentNumber crmIndiaVoiceSipUser").lean();
  const provider = "9ance";
  if (!agent?.crmIndiaVoiceDeskphone || !agent.crmIndiaVoiceAgentNumber) throw new CrmError(409, "9ance line pending. Your owner can link your assigned line in the CRM.");
  if (!indiaVoice.configured()) throw new CrmError(503, "9ance calling is awaiting provider setup.");
  const browserCall = browserUser !== undefined;
  if (browserCall && (!agent.crmIndiaVoiceSipUser || agent.crmIndiaVoiceSipUser !== browserUser)) {
    throw new CrmError(409, "Refresh the CRM and connect your assigned 9ance headset.");
  }
  if (!privateContacts && !browserCall && agent.crmIndiaVoiceSipUser) {
    throw new CrmError(409, "Use the headset in the CRM to call from this account.");
  }
  const now = new Date();
  const request = { key, state: "pending", startedAt: now, provider, ...(browserCall && { agent: assignedTo }) };
  const available = { "dialRequest.key": { $ne: key }, $or: [
    { "dialRequest.state": { $ne: "pending" } },
    { "dialRequest.startedAt": { $lt: new Date(+now - 45_000) } },
  ] };
  const lead = await Lead.findOneAndUpdate({
    ...mainDesk, ...target, assignedTo, status: { $ne: "closed" }, ...contactable,
    ...(target.phone && { lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] } }), ...available,
    ...(privateContacts && { phone: { $regex: /^\+(?!971)[1-9]\d{6,14}$/ }, assignmentPending: { $ne: true },
      lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] } }),
  }, { $set: { dialRequest: request } }, { new: true }).lean();
  if (!lead) {
    const current = await Lead.findOne({ ...mainDesk, ...target, assignedTo }).select("dialRequest status lastOutcome assignmentPending phone").lean();
    if (!current && target.phone) return claimDialPadNumber(target.phone, assignedTo, request, available);
    if (!current) throw new CrmError(404, "Assigned lead not found.");
    if (target.phone && current.lastOutcome === "number_not_in_use") throw new CrmError(409, "This number is marked as not in use.");
    if (current.lastOutcome === "do_not_call") throw new CrmError(409, "This lead is marked Do not call back.");
    if (current.status === "closed") throw new CrmError(409, "This lead is closed.");
    if (privateContacts && (current.assignmentPending || current.lastOutcome === "number_not_in_use" || !/^\+(?!971)[1-9]\d{6,14}$/.test(current.phone || ""))) {
      throw new CrmError(409, "This CRM lead is not available for calling.");
    }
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
  await Lead.updateOne({ ...mainDesk, ...target, assignedTo, "dialRequest.key": key }, {
    $set: { "dialRequest.state": state, ...(callId ? { "dialRequest.callId": callId } : {}) },
  });
  return { state, mode: "live", provider };
}

// A headset attempt moves only the caller's fresh lead. Verified pickups come from provider reports.
async function markBrowserAttempt(principal, phone, requestId) {
  assertRequestId(requestId);
  if (typeof phone !== "string" || !/^\+[1-9]\d{6,14}$/.test(phone)) throw new CrmError(400, "Invalid dialed number.");
  const agent = asId(principal.id);
  await Lead.updateOne({
    ...mainDesk, phone, assignedTo: agent, "dialRequest.agent": agent, "dialRequest.key": requestId,
    "dialRequest.provider": "9ance", status: "new", lastOutcome: { $in: [null, ""] },
    accountOpened: { $ne: true }, followUpAt: null, $expr: { $lte: ["$assignedAt", "$dialRequest.startedAt"] },
  }, { $set: { status: "worked" } });
}

const browserDialEndKinds = new Set(["sip_reject", "remote_hangup", "local_hangup", "invite_failed", "transport_lost", "other"]);

async function endBrowserDial(principal, phone, requestId, disposition) {
  assertRequestId(requestId);
  if (typeof phone !== "string" || !/^\+[1-9]\d{6,14}$/.test(phone)) throw new CrmError(400, "Invalid dialed number.");
  const result = await Lead.updateOne({
    ...mainDesk, phone, "dialRequest.agent": asId(principal.id), "dialRequest.key": requestId,
    "dialRequest.provider": "9ance", "dialRequest.state": "pending",
  }, { $set: { "dialRequest.state": "completed" } });
  if (!result?.modifiedCount || !browserDialEndKinds.has(disposition?.kind)) return;
  const { kind, sip, q850, sipAnswered, registrationLost } = disposition;
  console.info("BDFX 9ance browser call ended", JSON.stringify({
    kind, sipAnswered: sipAnswered === true, registrationLost: registrationLost === true,
    ...(Number.isInteger(sip) && sip >= 300 && sip <= 699 && { sip }),
    ...(Number.isInteger(q850) && q850 >= 1 && q850 <= 127 && { q850 }),
  }));
}

module.exports = { dial, dialNumber, markBrowserAttempt, endBrowserDial };

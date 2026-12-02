const Lead = require("../models/CrmLead");
const Staff = require("../models/AdminAccount");
const indiaVoice = require("./crmIndiaVoice.service");
const { CrmError, asId, assertRequestId, staffFilter, contactable } = require("./crm.service");

async function dial(principal, leadId, key, browserUser) {
  assertRequestId(key);
  const id = asId(leadId);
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
  const lead = await Lead.findOneAndUpdate({
    _id: id, assignedTo, status: { $ne: "closed" }, ...contactable, "dialRequest.key": { $ne: key },
    $or: [
      { "dialRequest.state": { $ne: "pending" } },
      { "dialRequest.startedAt": { $lt: new Date(+now - 45_000) } },
    ],
  }, { $set: { dialRequest: { key, state: "pending", startedAt: now, provider } } }, { new: true }).lean();
  if (!lead) {
    const current = await Lead.findOne({ _id: id, assignedTo }).select("dialRequest status lastOutcome").lean();
    if (!current) throw new CrmError(404, "Assigned lead not found.");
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
  await Lead.updateOne({ _id: id, assignedTo, "dialRequest.key": key }, {
    $set: { "dialRequest.state": state, ...(callId ? { "dialRequest.callId": callId } : {}) },
  });
  return { state, mode: "live", provider };
}

module.exports = { dial };

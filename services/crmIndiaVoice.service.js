const { timingSafeEqual } = require("node:crypto");
const axios = require("axios");
const Staff = require("../models/AdminAccount");
const Lead = require("../models/CrmLead");
const Call = require("../models/CrmCall");
const { CrmError, asId, staffFilter, ensureCrmIndexes } = require("./crm.service");
const { mainDesk } = require("./crmDeskScope");
const { normalizePhone } = require("../utils/registrationIdentity");
const { indiaVoiceConfigured } = require("./crmIndiaVoiceConfig");

const endpoint = "https://indiavoice.rpdigitalphone.com/api_v3/click_to_call_v2";
const deskphonePattern = /^\*?\d{2,16}$/;
const callIdPattern = /^[a-z\d_.-]{1,120}$/i;

const { delegatedCallerFilter } = require("./adminPolicy");

async function setAgent(id, input, { staff = Staff, actor } = {}) {
  const filter = { ...staffFilter, ...mainDesk, _id: asId(id) };
  if (actor?.adminRole === "manager") filter.$and = [delegatedCallerFilter(actor)];
  if (typeof input?.deskphone !== "string" || typeof input.agentNumber !== "string") {
    throw new CrmError(400, "Enter the 9ance deskphone and the agent's calling number.");
  }
  const deskphone = input.deskphone.trim();
  const number = input.agentNumber.trim();
  const clear = !deskphone && !number;
  const extension = input.extension;
  if (extension !== undefined && (typeof extension !== "string" || (extension && (clear || !deskphonePattern.test(extension))))) {
    throw new CrmError(400, "Enter the provider-issued extension.");
  }
  const sipUser = input.sipUser;
  if (sipUser !== undefined && (typeof sipUser !== "string" || (sipUser && (clear || !/^[a-zA-Z0-9*_.-]{1,80}$/.test(sipUser))))) {
    throw new CrmError(400, "Enter the agent's SIP username exactly as issued by 9ance.");
  }
  const phone = normalizePhone(number);
  if (!clear && (!deskphonePattern.test(deskphone) || !number.startsWith("+") || !phone)) {
    throw new CrmError(400, "Use the assigned deskphone and an agent number with country code.");
  }
  if (!clear) {
    await Promise.all(["crmIndiaVoiceDeskphone", "crmIndiaVoiceAgentNumber", ...(sipUser ? ["crmIndiaVoiceSipUser"] : [])].map(field =>
      staff.collection.createIndex({ [field]: 1 }, { unique: true, sparse: true })));
  }
  const update = clear ? { $unset: { crmIndiaVoiceDeskphone: "", crmIndiaVoiceAgentNumber: "", crmIndiaVoiceSipUser: "", crmIndiaVoiceExtension: "" } }
    : { $set: { crmIndiaVoiceDeskphone: deskphone, crmIndiaVoiceAgentNumber: phone } };
  if (!clear && sipUser !== undefined) {
    if (sipUser) update.$set.crmIndiaVoiceSipUser = sipUser;
    else update.$unset = { crmIndiaVoiceSipUser: "" };
  }
  if (!clear && extension !== undefined) {
    if (extension) update.$set.crmIndiaVoiceExtension = extension;
    else update.$unset = { ...update.$unset, crmIndiaVoiceExtension: "" };
  }
  try {
    update.$unset = { ...update.$unset, crmHashmiAgentId: "" };
    const result = await staff.updateOne(filter, update, { runValidators: true });
    if (!result.matchedCount) {
      throw new CrmError(404, "Active CRM agent not found.");
    }
  } catch (error) {
    if (error.code === 11000) throw new CrmError(409, "That SIP username, deskphone or calling number belongs to another CRM agent.");
    throw error;
  }
}

function providerAgentNumber(agentNumber) {
  return /^\+91[6-9]\d{9}$/.test(agentNumber) ? "0" + agentNumber.slice(3) : agentNumber.replace(/^\+/, "");
}

async function requestCall(phone, agent, get = axios.get, env = process.env) {
  // IndiaVoice registers Indian agent mobiles with the domestic trunk prefix.
  const agentNumber = agent.crmIndiaVoiceAgentNumber;
  const params = {
    calling_party_a: providerAgentNumber(agentNumber),
    calling_party_b: phone.replace(/^\+/, ""),
    deskphone: agent.crmIndiaVoiceDeskphone,
    call_from_did: 1, waittime: 30,
  };
  if (env.BDFX_INDIAVOICE_UID?.trim()) params.uid = env.BDFX_INDIAVOICE_UID.trim();
  const { data } = await get(endpoint, {
    params, auth: { username: env.BDFX_INDIAVOICE_API_USERNAME.trim(), password: env.BDFX_INDIAVOICE_API_PASSWORD },
    timeout: 10000, maxRedirects: 0, headers: { Accept: "application/json" },
  });
  const outcomes = [data?.type, data?.status];
  if (data?.success === false || outcomes.some(value => ["failed", "error", "rejected"].includes(value))) {
    return { state: "rejected" };
  }
  if (data?.success === true || outcomes.includes("success")) {
    const sid = data.CallSid || data.callid;
    return { state: "accepted", ...(typeof sid === "string" && callIdPattern.test(sid) ? { callId: sid } : {}) };
  }
  return { state: "unconfirmed" };
}

function reportAuthorized(provided, expected = process.env.BDFX_INDIAVOICE_REPORT_KEY) {
  if (typeof expected !== "string" || expected.length < 32 || typeof provided !== "string") return false;
  const actual = Buffer.from(provided);
  const key = Buffer.from(expected);
  return actual.length === key.length && timingSafeEqual(actual, key);
}

// IndiaVoice call timestamps without an offset are local to the provider account.
function reportDate(value, offset) {
  if (typeof value !== "string") return null;
  let iso = value.trim().replace(" ", "T");
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(iso)) return null;
  if (!/(?:Z|[+-]\d\d:\d\d)$/.test(iso)) {
    if (!/^[+-]\d\d:\d\d$/.test(offset || "")) return null;
    iso += offset;
  }
  const date = new Date(iso);
  return Number.isFinite(+date) ? date : null;
}

function reportPhone(value) {
  if (typeof value !== "string" || !/^[+\d ()-]{7,24}$/.test(value)) return null;
  const digits = value.replace(/\D/g, "");
  if (value.startsWith("+")) return normalizePhone(value);
  if (digits.startsWith("00")) return normalizePhone("+" + digits.slice(2));
  if (/^0?[6-9]\d{9}$/.test(digits)) return normalizePhone("+91" + digits.slice(-10));
  return normalizePhone("+" + digits);
}

async function recordReport(payload, offset = process.env.BDFX_INDIAVOICE_REPORT_UTC_OFFSET, scopedAgent) {
  if (payload?.type !== "call_report" || typeof payload.CallSid !== "string" || !callIdPattern.test(payload.CallSid)) return false;
  const occurredAt = reportDate(payload.StartTime, offset);
  const agentPhone = reportPhone(payload.SourceNumber);
  const clientPhone = reportPhone(payload.DestinationNumber);
  const end = reportDate(payload.EndTime, offset);
  if (!occurredAt || !end || end < occurredAt || !agentPhone || !clientPhone || agentPhone === clientPhone) return false;
  const agent = await Staff.findOne({ ...staffFilter, ...mainDesk, crmIndiaVoiceAgentNumber: agentPhone,
    ...(scopedAgent ? { _id: scopedAgent._id, crmIndiaVoiceDeskphone: scopedAgent.crmIndiaVoiceDeskphone } : {}) }).select("_id").lean();
  if (!agent) return false;
  // Require evidence that the customer leg started. Ringing the agent alone is not an attempt.
  const customerStart = reportDate(payload.LegB_Start_time, offset);
  const pickedUp = reportDate(payload.LegB_Picked_time, offset);
  if ((!customerStart && !pickedUp) || (customerStart && (customerStart < occurredAt || customerStart > end)) ||
      (pickedUp && (pickedUp < (customerStart || occurredAt) || pickedUp > end))) return false;
  const lead = await Lead.findOne({ ...mainDesk, assignedTo: agent._id, phone: clientPhone, assignedAt: { $lte: occurredAt } }).select("_id").lean();
  const seconds = pickedUp ? Math.floor((end - pickedUp) / 1000) : 0;
  const reported = /^\d+$/.test(String(payload.TalkDuration ?? "")) ? Number(payload.TalkDuration) : seconds;
  const media = lead && pickedUp && require("./crmOwnerChannels").recordingUrl("indiavoice", payload.CallRecordingUrl);
  const eventKey = "indiavoice:" + payload.CallSid;
  await ensureCrmIndexes(Call);
  const filter = { eventKey, agent: agent._id, ...(lead ? { lead: { $in: [null, lead._id] } } : {}) };
  const update = {
    $setOnInsert: { eventKey, kind: "indiavoice", providerCallId: payload.CallSid, customerPhone: clientPhone, agent: agent._id, attempted: true, occurredAt },
    $max: { connected: Boolean(pickedUp), talkSeconds: pickedUp ? Math.min(seconds, reported) : 0 },
    ...((lead || pickedUp) ? { $set: { ...(lead ? { lead: lead._id } : {}), ...(pickedUp ? { customerAnsweredAt: pickedUp } : {}), ...(media ? { recordingUrl: media } : {}) } } : {}),
  };
  try { await Call.updateOne(filter, update, { upsert: true }); }
  catch (err) {
    if (err.code !== 11000) throw err;
    if (!(await Call.updateOne(filter, update)).matchedCount) return false;
  }
  if (lead) await Lead.updateOne({ _id: lead._id, assignedTo: agent._id, assignedAt: { $lte: occurredAt }, status: "new",
    lastOutcome: null, followUpAt: null, accountOpened: { $ne: true },
    $or: [{ registeredAt: null }, { registeredAt: { $lte: occurredAt } }] }, { $set: { status: "worked" } });
  return true;
}

module.exports = { setAgent, requestCall, recordReport, reportAuthorized, providerAgentNumber, reportPhone, reportDate, configured: indiaVoiceConfigured };

const { randomUUID } = require("node:crypto");
const axios = require("axios");
const Attempt = require("../models/CrmVoigerAttempt");
const Call = require("../models/CrmCall");
const { deskPhone } = require("./crmCountryDesk.service");
const { SRI_LANKA } = require("./crmDeskScope");
const { ensureCrmIndexes, reconcileAttemptedLeads } = require("./crm.service");

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const crmId = /^[a-f0-9]{24}$/i;
const offsetDate = /(?:Z|[+-]\d{2}:\d{2})$/i;
const pollMs = 30_000;
const clockTolerance = 30_000;
const startWindow = 5 * 60_000;
const retention = 3 * 86_400_000;
const pageSize = 100;
const maxPages = 10;
const finishedResults = new Set(["answered", "busy", "no_answer", "cancelled", "failed"]);

function readConfig(env = process.env) {
  const base = env.BDFX_VOIGER_API_BASE?.trim().replace(/\/(?:v1\/?)?$/, "");
  const token = env.BDFX_VOIGER_REPORT_PAT?.trim();
  if (!/^https:\/\/api\.[a-z0-9-]+\.[a-z0-9-]+\.voiger\.io$/.test(base || "") ||
      !/^voi_pat_\S{8,512}$/.test(token || "")) return null;
  try {
    const links = Object.entries(JSON.parse(env.BDFX_VOIGER_AGENT_LINKS || "{}"));
    if (!links.length || links.some(([id, provider]) => !crmId.test(id) || typeof provider !== "string" || !uuid.test(provider))) return null;
    const agents = new Map(links.map(([id, provider]) => [id.toLowerCase(), provider.toLowerCase()]));
    if (agents.size !== links.length || new Set(agents.values()).size !== agents.size) return null;
    return { base, token, agents };
  } catch {
    return null;
  }
}

async function prepareDial(agent, lead, phone, { config = readConfig(), attempts = Attempt, now = new Date() } = {}) {
  const trackingId = randomUUID();
  const voigerAgent = config?.agents.get(String(agent).toLowerCase());
  if (voigerAgent) {
    await attempts.create({ _id: trackingId, agent, lead, voigerAgent, phone, requestedAt: now,
      nextCheckAt: new Date(+now + pollMs), expiresAt: new Date(+now + retention) });
  }
  return { phone, trackingId };
}

function callTime(value) {
  if (typeof value !== "string" || !offsetDate.test(value)) return NaN;
  return Date.parse(value);
}

function verifiedCall(row, attempt, now) {
  if (!row || row.tracking_id !== attempt._id || row.direction !== "outbound" || row.status !== "finished" ||
      !finishedResults.has(row.result) || typeof row.id !== "string" || !uuid.test(row.id) ||
      row.phantom === true || deskPhone(row.callee?.number, SRI_LANKA) !== attempt.phone) return null;
  const sameAgent = value => typeof value === "string" && value.toLowerCase() === attempt.voigerAgent;
  const caller = row.caller;
  const isMappedCaller = (caller?.type === "agent" && sameAgent(caller.reference)) ||
    Array.isArray(row.call_participants) && row.call_participants.some(participant =>
      participant?.type === "agent" && participant.role === "caller" && sameAgent(participant.reference_id));
  if (!isMappedCaller) return null;
  const startedAt = callTime(row.started_at);
  if (!Number.isFinite(startedAt) || startedAt < +attempt.requestedAt - clockTolerance ||
      startedAt > +attempt.requestedAt + startWindow || startedAt > +now + clockTolerance) return null;
  const connected = row.result === "answered" && row.voicemail !== true;
  const answeredAt = callTime(row.answered_at);
  if (connected && (!Number.isFinite(answeredAt) || answeredAt < startedAt || answeredAt > +now + clockTolerance)) return null;
  return {
    eventKey: "voiger:" + attempt._id, kind: "voiger", providerCallId: row.id, agent: attempt.agent, lead: attempt.lead,
    customerPhone: attempt.phone, attempted: true, connected, occurredAt: new Date(startedAt),
    talkSeconds: connected ? (Number.isSafeInteger(row.talk_time) && row.talk_time >= 0 ? row.talk_time : null) : 0,
    ...(connected && { customerAnsweredAt: new Date(answeredAt) }),
  };
}

async function fetchPage(config, params, get = axios.get) {
  const { data } = await get(config.base + "/v1/admin/calls", {
    params, paramsSerializer: { indexes: null },
    headers: { Authorization: "Bearer " + config.token, Accept: "application/json" },
    timeout: 8000, maxRedirects: 0, maxContentLength: 4_000_000,
  });
  if (!Array.isArray(data?.calls) || data.calls.length > pageSize) throw new Error("Unexpected Voiger calls response");
  return data.calls;
}

async function syncReports(config, { now = new Date(), attempts = Attempt, calls = Call, readPage = fetchPage,
  ensure = ensureCrmIndexes, reconcile = reconcileAttemptedLeads } = {}) {
  const due = { nextCheckAt: { $lte: now }, expiresAt: { $gt: now } };
  const first = await attempts.findOne(due).sort({ nextCheckAt: 1, _id: 1 }).lean();
  if (!first) return 0;
  const end = new Date(+first.requestedAt + startWindow);
  const batch = await attempts.find({ ...due, requestedAt: { $gte: first.requestedAt, $lte: end } }).sort({ nextCheckAt: 1, _id: 1 }).limit(pageSize).lean();
  const pending = new Map(batch.map(attempt => [attempt._id, attempt]));
  if (batch.length) await attempts.updateMany({ _id: { $in: batch.map(attempt => attempt._id) }, ...due },
    { $set: { nextCheckAt: new Date(+now + pollMs * 2) } });
  if (!pending.size) return 0;
  const filters = {
    agent_id: [...new Set([...pending.values()].map(attempt => attempt.voigerAgent))],
    direction: ["outbound"],
    started_at__gte: new Date(+first.requestedAt - clockTolerance).toISOString(),
    started_at__lte: new Date(Math.min(+now + clockTolerance, +end + startWindow)).toISOString(),
    _limit: pageSize,
  };
  let saved = 0;
  for (let page = 0; pending.size && page < maxPages; page++) {
    const rows = await readPage(config, { ...filters, _skip: page * pageSize });
    for (const row of rows) {
      const attempt = pending.get(row?.tracking_id);
      if (!attempt) continue;
      const record = verifiedCall(row, attempt, now);
      if (!record) continue;
      await ensure(calls);
      try {
        await calls.updateOne({ eventKey: record.eventKey }, { $setOnInsert: record }, { upsert: true });
      } catch (error) {
        if (error.code !== 11000 || !await calls.exists({ eventKey: record.eventKey })) throw error;
      }
      await reconcile([attempt.lead]);
      await attempts.deleteOne({ _id: attempt._id });
      pending.delete(attempt._id);
      saved++;
    }
    if (rows.length < pageSize) break;
  }
  return saved;
}

function start() {
  const config = readConfig();
  if (!config) return;
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await syncReports(config);
    } catch (error) {
      const status = error.response?.status;
      console.warn("Voiger call reports could not refresh.", Number.isInteger(status) ? status : "");
    } finally {
      running = false;
    }
  }
  void tick();
  const timer = setInterval(tick, pollMs);
  timer.unref();
  return timer;
}

module.exports = { readConfig, prepareDial, verifiedCall, fetchPage, syncReports, start };

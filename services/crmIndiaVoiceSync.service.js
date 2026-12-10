const axios = require("axios");
const { createHash } = require("node:crypto");
const Staff = require("../models/AdminAccount");
const { staffFilter } = require("./crm.service");
const { configured, providerAgentNumber, recordReport, reportDate, reportPhone } = require("./crmIndiaVoice.service");

const endpoint = "https://indiavoice.rpdigitalphone.com/api_v3/call_list_v2";
const pollMs = 60_000;
const historyRefreshMs = 15 * pollMs;
const dayMs = 86_400_000;
const pageSize = 25;

function lineNumber(value) {
  return typeof value === "string" ? value.replace(/^\*/, "") : "";
}

function belongsToLine(row, agent, lines) {
  return row && lines.includes(lineNumber(String(row.deskphone ?? ""))) &&
    reportPhone(row.member_num) === agent.crmIndiaVoiceAgentNumber;
}

function callReport(row, agent, offset, now, { since,
  lines = [lineNumber(agent.crmIndiaVoiceDeskphone)] } = {}) {
  if (!row || typeof row.sid_id !== "string" || !/^[1-9]\d{0,24}(?:\.\d{1,12})?$/.test(row.sid_id)) return null;
  if (row.callresult !== "Click-to-call" || !belongsToLine(row, agent, lines)) return null;
  const start = reportDate(row.startdatetime, offset);
  const end = reportDate(row.enddatetime, offset);
  const picked = reportDate(row.LegB_Picked_time, offset);
  const answered = row.callstatus === "ANSWER";
  if (!start || !end || end < start || +end > now || (since === undefined ? +end < now - 7 * dayMs : +start < since) ||
      (answered ? !picked : picked || row.callstatus !== "CANCEL-customer")) return null;
  return { type: "call_report", CallSid: row.sid_id, SourceNumber: row.member_num, DestinationNumber: row.caller_num,
    StartTime: row.startdatetime, EndTime: row.enddatetime, LegB_Start_time: row.LegB_Start_time,
    LegB_Picked_time: answered ? row.LegB_Picked_time : "" };
}

function requestedHistory(value) {
  const match = /^(\d{2,16}):(\d{4}-\d{2}-\d{2})$/.exec(value ?? "");
  if (!match) return null;
  const date = reportDate(`${match[2]} 00:00:00`, "+04:00");
  return date && new Date(+date + 4 * 60 * 60 * 1000).toISOString().slice(0, 10) === match[2]
    ? { extension: match[1], since: +date, day: match[2] } : null;
}

function readPageData(data, page) {
  const total = Number(data?.total);
  if (data?.type === "success" && Array.isArray(data.result) && Number(data.current_page) === page &&
      Number.isSafeInteger(total) && total >= 0) return { rows: data.result, total };
  const error = new Error("Invalid report page");
  error.report = {
    type: ["success", "error", "failed", "fail", "no_records"].includes(data?.type) ? data.type : typeof data,
    rows: Array.isArray(data?.result) ? data.result.length : null,
    page: Number.isSafeInteger(Number(data?.current_page)) ? Number(data.current_page) : null,
    total: Number.isSafeInteger(total) && total >= 0 ? total : null,
  };
  throw error;
}

function createSync({ post = axios.post, staff = Staff, save = recordReport, env = process.env, now = Date.now, log = console } = {}) {
  const state = new Map();
  const history = requestedHistory(env.BDFX_INDIAVOICE_HISTORY_FROM);
  let running = false;
  async function requestPage(agent, page, deskphone, historical) {
    const body = new URLSearchParams({ member_num: providerAgentNumber(agent.crmIndiaVoiceAgentNumber),
      deskphone, current_page: String(page) });
    const options = { auth: { username: env.BDFX_INDIAVOICE_API_USERNAME.trim(), password: env.BDFX_INDIAVOICE_API_PASSWORD },
      timeout: 20000, maxRedirects: 0, maxContentLength: 1024 * 1024 };
    let response;
    try {
      response = await post(endpoint, body, { ...options, adapter: "fetch", fetchOptions: { redirect: "error" } });
    } catch (error) {
      if (!historical || error.response || !["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT"].includes(error.code)) throw error;
      // A read can be retried through the Node transport when fetch cannot reach the provider.
      response = await post(endpoint, body, { ...options, adapter: "http" });
    }
    return readPageData(response.data, page);
  }

  async function firstPage(agent, progress) {
    const [primary, alternate] = progress.lines;
    const deskphone = progress.deskphone || primary;
    let result;
    try {
      result = await requestPage(agent, 1, deskphone, progress.historical);
    } catch (error) {
      if (!alternate || progress.deskphone || !error.report) throw error;
      log.warn("CRM IndiaVoice history primary lookup rejected:", error.report);
    }
    if (alternate && !progress.deskphone && !result?.rows.some(row => belongsToLine(row, agent, progress.lines))) {
      const byExtension = await requestPage(agent, 1, alternate, true);
      if (byExtension.rows.some(row => belongsToLine(row, agent, progress.lines))) {
        progress.deskphone = alternate;
        return byExtension;
      }
      if (!result) return byExtension;
    }
    if (result.rows.some(row => belongsToLine(row, agent, progress.lines))) progress.deskphone = deskphone;
    return result;
  }

  async function readPage(agent, page, progress) {
    const { rows, total } = page === 1 ? await firstPage(agent, progress) :
      await requestPage(agent, page, progress.deskphone || progress.lines[0], progress.historical);
    const offset = env.BDFX_INDIAVOICE_REPORT_UTC_OFFSET || "+05:30";
    const current = now();
    const since = progress.historical ? history.since : undefined;
    let saved = 0;
    let verified = 0;
    const matched = rows.filter(row => belongsToLine(row, agent, progress.lines));
    for (const row of matched) {
      const report = callReport(row, agent, offset, current, { since, lines: progress.lines });
      if (!report) continue;
      verified++;
      const fingerprint = createHash("sha256").update(JSON.stringify(report)).digest("hex");
      if (progress.seen.get(report.CallSid) === fingerprint) continue;
      if (await save(report, offset, agent)) {
        progress.hasVerified = true;
        progress.seen.set(report.CallSid, fingerprint);
        if (progress.seen.size > 2500) progress.seen.delete(progress.seen.keys().next().value);
        saved++;
      }
    }
    if (saved || !progress.hasPage) log.info("CRM IndiaVoice call history:", saved, "records reconciled from", rows.length, "rows on page", page);
    if (progress.historical && (!progress.hasPage || page > 1 && !progress.completed)) {
      log.info("CRM IndiaVoice requested replay:", { from: history.day, page, total, rows: rows.length,
        member: rows.filter(row => reportPhone(row?.member_num) === agent.crmIndiaVoiceAgentNumber).length,
        matched: matched.length, clickToCall: matched.filter(row => row.callresult === "Click-to-call").length,
        answered: matched.filter(row => row.callstatus === "ANSWER").length,
        pickupTimes: matched.filter(row => reportDate(row.LegB_Picked_time, offset)).length, verified, saved });
    }
    progress.hasPage = true;
    // The provider returns 25 rows on each complete page. A changing live first page can overlap the next page.
    return (!progress.historical || matched.length > 0) && rows.length >= pageSize && page * pageSize < total;
  }

  async function syncAgent(agent, historical = false) {
    const key = String(agent._id);
    const primary = lineNumber(agent.crmIndiaVoiceDeskphone);
    const extension = historical ? lineNumber(agent.crmIndiaVoiceExtension) : primary;
    const lines = [...new Set([primary, extension])];
    const mapping = `${lines.join(",")}:${agent.crmIndiaVoiceAgentNumber}:${historical}`;
    let progress = state.get(key);
    if (progress?.mapping !== mapping) {
      progress = { mapping, lines, historical, nextPage: 2, resumeAt: 0, seen: new Map(), hasPage: false };
      state.set(key, progress);
    }
    const hasHistory = await readPage(agent, 1, progress);
    if (now() < progress.resumeAt) return;
    const pages = historical && !progress.completed ? 6 : 1;
    for (let i = 0; i < pages; i++) {
      if (hasHistory && await readPage(agent, progress.nextPage, progress)) { progress.nextPage++; continue; }
      if (historical && !progress.completed && progress.hasVerified) {
        log.info("CRM IndiaVoice requested replay completed:", { from: history.day, lastPage: hasHistory ? progress.nextPage : 1 });
      }
      progress.completed = progress.hasVerified;
      progress.nextPage = 2;
      if (hasHistory || historical) progress.resumeAt = now() + historyRefreshMs;
      break;
    }
  }

  async function tick() {
    if (running || !configured(env)) return;
    running = true;
    try {
      const agents = await staff.find({ ...staffFilter, crmIndiaVoiceDeskphone: { $type: "string" },
        crmIndiaVoiceAgentNumber: { $type: "string" } }).select("_id crmIndiaVoiceDeskphone crmIndiaVoiceAgentNumber crmIndiaVoiceExtension").lean();
      const historyMatches = history && history.since <= now() ?
        agents.filter(agent => lineNumber(agent.crmIndiaVoiceExtension) === history.extension) : [];
      const ids = new Set(agents.map(a => String(a._id)));
      for (const id of state.keys()) if (!ids.has(id)) state.delete(id);
      for (let i = 0; i < agents.length; i += 2) {
        const batch = agents.slice(i, i + 2);
        const results = await Promise.allSettled(batch.map(agent => syncAgent(agent, historyMatches.length === 1 && historyMatches[0] === agent)));
        for (const [j, result] of results.entries()) if (result.status === "rejected") {
          const error = result.reason;
          const status = error?.response?.status;
          const code = ["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ENOTFOUND"].includes(error?.code) ? error.code : null;
          log.warn("CRM IndiaVoice call history unavailable:", status || "request or report format");
          if (historyMatches.length === 1 && historyMatches[0] === batch[j]) {
            log.warn("CRM IndiaVoice requested replay unavailable:", { status, code, report: error?.report });
          }
        }
      }
    } catch {
      log.warn("CRM IndiaVoice agent mappings unavailable");
    } finally {
      running = false;
    }
  }
  function start() {
    void tick();
    const timer = setInterval(tick, pollMs);
    timer.unref();
    return timer;
  }
  return { tick, start };
}
module.exports = { ...createSync(), createSync, callReport };

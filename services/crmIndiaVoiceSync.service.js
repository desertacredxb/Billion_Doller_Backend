const axios = require("axios");
const { createHash } = require("node:crypto");
const Staff = require("../models/AdminAccount");
const { staffFilter } = require("./crm.service");
const { mainDesk } = require("./crmDeskScope");
const { configured, providerAgentNumber, recordReport, reportDate, reportPhone } = require("./crmIndiaVoice.service");

const endpoint = "https://indiavoice.rpdigitalphone.com/api_v3/call_list_v2";
const pollMs = 60_000;
const historyRefreshMs = 15 * pollMs;
const dayMs = 86_400_000;
const pageSize = 25;

function lineNumber(value) {
  return typeof value === "string" ? value.replace(/^\*/, "") : "";
}

function belongsToMember(row, agent) {
  return row && reportPhone(row.member_num) === agent.crmIndiaVoiceAgentNumber;
}

function belongsToLine(row, agent, lines, memberOnly = false) {
  return belongsToMember(row, agent) && (memberOnly || lines.includes(lineNumber(String(row.deskphone ?? ""))));
}

function callReport(row, agent, offset, now, { since,
  lines = [lineNumber(agent.crmIndiaVoiceDeskphone)], memberOnly = false } = {}) {
  if (!row || typeof row.sid_id !== "string" || !/^[1-9]\d{0,24}(?:\.\d{1,12})?$/.test(row.sid_id)) return null;
  if (row.callresult !== "Click-to-call" || !belongsToLine(row, agent, lines, memberOnly)) return null;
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
  const match = /^(\d{2,16}):(\d{4}-\d{2}-\d{2})(?::([1-9]\d{0,5}):([1-9]\d{0,9}))?$/.exec(value ?? "");
  if (!match) return null;
  const date = reportDate(`${match[2]} 00:00:00`, "+04:00");
  if (!date || new Date(+date + 4 * 60 * 60 * 1000).toISOString().slice(0, 10) !== match[2]) return null;
  const lastPage = Number(match[3]);
  const total = Number(match[4]);
  const checkpoint = lastPage * pageSize < total ? { lastPage, total } : null;
  return { extension: match[1], since: +date, day: match[2], checkpoint };
}

function readPageData(data, page) {
  const total = Number(data?.total);
  if (data?.type === "success" && Number(data.current_page) === page && Number.isSafeInteger(total) && total >= 0) {
    if (Array.isArray(data.result)) return { rows: data.result, total };
    if (total === 0) return { rows: [], total };
  }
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
  let historicalAdapter = "http";
  let running = false;
  async function requestPage(agent, page, lookup, historical) {
    const body = new URLSearchParams({ member_num: providerAgentNumber(agent.crmIndiaVoiceAgentNumber), current_page: String(page) });
    if (lookup.deskphone) body.set("deskphone", lookup.deskphone);
    const options = { auth: { username: env.BDFX_INDIAVOICE_API_USERNAME.trim(), password: env.BDFX_INDIAVOICE_API_PASSWORD },
      timeout: historical ? 45000 : 20000, maxRedirects: 0, maxContentLength: 1024 * 1024 };
    const read = adapter => post(endpoint, body, { ...options, adapter,
      ...(adapter === "fetch" ? { fetchOptions: { redirect: "error" } } : {}) });
    const adapter = historical ? historicalAdapter : "fetch";
    let usedAdapter = adapter;
    let response;
    try {
      response = await read(adapter);
    } catch (error) {
      if (!historical || error.response || !["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT"].includes(error.code)) throw error;
      usedAdapter = adapter === "http" ? "fetch" : "http";
      response = await read(usedAdapter);
    }
    const result = readPageData(response.data, page);
    const memberOnly = !lookup.deskphone;
    if (memberOnly && !result.rows.every(row => belongsToMember(row, agent))) {
      const error = new Error("Provider member history contains unrelated calls");
      error.report = { type: "member-scope-mismatch", page, rows: result.rows.length };
      throw error;
    }
    if (historical) historicalAdapter = usedAdapter;
    return { ...result, memberOnly };
  }

  async function firstPage(agent, progress) {
    if (progress.lookup) return requestPage(agent, 1, progress.lookup, progress.historical);
    const lookups = progress.lines.map(deskphone => ({ deskphone }));
    // Some linked members have records under the provider's member search without a deskphone filter.
    // In that response the provider can report a shared originating deskphone. Validate every
    // row's member number and keep the assigned-line check for filtered deskphone responses.
    if (progress.historical && history.checkpoint) lookups.unshift({});
    else if (progress.historical) lookups.push({});
    let result;
    let failure;
    for (const lookup of lookups) {
      try {
        const page = await requestPage(agent, 1, lookup, progress.historical);
        if (page.rows.some(row => belongsToLine(row, agent, progress.lines, page.memberOnly))) {
          progress.lookup = lookup;
          return page;
        }
        if (!result || page.rows.some(row => belongsToMember(row, agent))) result = page;
      } catch (error) {
        if (!progress.historical || !error.report) throw error;
        failure = error;
      }
    }
    if (!result) throw failure;
    return result;
  }

  async function readPage(agent, page, progress) {
    const { rows, total, memberOnly } = page === 1 ? await firstPage(agent, progress) :
      await requestPage(agent, page, progress.lookup || { deskphone: progress.lines[0] }, progress.historical);
    const offset = env.BDFX_INDIAVOICE_REPORT_UTC_OFFSET || "+05:30";
    const current = now();
    const since = progress.historical ? history.since : undefined;
    let saved = 0;
    let verified = 0;
    const matched = rows.filter(row => belongsToLine(row, agent, progress.lines, memberOnly));
    for (const row of matched) {
      const report = callReport(row, agent, offset, current, { since, lines: progress.lines, memberOnly });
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
      log.info("CRM IndiaVoice requested replay:", JSON.stringify({ from: history.day, page, total, rows: rows.length,
        lookup: progress.lookup ? progress.lookup.deskphone ? "deskphone" : "member" : "no match",
        member: rows.filter(row => reportPhone(row?.member_num) === agent.crmIndiaVoiceAgentNumber).length,
        matched: matched.length, clickToCall: matched.filter(row => row.callresult === "Click-to-call").length,
        answered: matched.filter(row => row.callstatus === "ANSWER").length,
        pickupTimes: matched.filter(row => reportDate(row.LegB_Picked_time, offset)).length, verified, saved }));
    }
    const checkpoint = page === 1 && !progress.hasPage && progress.historical ? history.checkpoint : null;
    // Resume only when the same member lookup still reports the checkpoint's row count.
    if (checkpoint && memberOnly && rows.length === pageSize && total === checkpoint.total) {
      progress.nextPage = checkpoint.lastPage + 1;
      log.info("CRM IndiaVoice requested replay resumed:", { from: history.day, nextPage: progress.nextPage, total });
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

  async function syncBatch(agents, historical = false) {
    const results = await Promise.allSettled(agents.map(agent => syncAgent(agent, historical)));
    for (const result of results) if (result.status === "rejected") {
      const error = result.reason;
      const status = error?.response?.status;
      const code = ["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ENOTFOUND"].includes(error?.code) ? error.code : null;
      log.warn("CRM IndiaVoice call history unavailable:", status || "request or report format");
      if (historical) log.warn("CRM IndiaVoice requested replay unavailable:", { status, code, report: error?.report });
    }
  }

  async function syncRegularAgents(agents) {
    for (let i = 0; i < agents.length; i += 2) await syncBatch(agents.slice(i, i + 2));
  }

  async function tick() {
    if (running || !configured(env)) return;
    running = true;
    try {
      const agents = await staff.find({ ...staffFilter, ...mainDesk, crmIndiaVoiceDeskphone: { $type: "string" },
        crmIndiaVoiceAgentNumber: { $type: "string" } }).select("_id crmIndiaVoiceDeskphone crmIndiaVoiceAgentNumber crmIndiaVoiceExtension").lean();
      const historyMatches = history && history.since <= now() ?
        agents.filter(agent => lineNumber(agent.crmIndiaVoiceExtension) === history.extension) : [];
      const ids = new Set(agents.map(a => String(a._id)));
      for (const id of state.keys()) if (!ids.has(id)) state.delete(id);
      const replayAgent = historyMatches.length === 1 ? historyMatches[0] : null;
      const regular = replayAgent ? agents.filter(agent => agent !== replayAgent) : agents;
      await Promise.all([syncRegularAgents(regular), replayAgent && syncBatch([replayAgent], true)]);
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

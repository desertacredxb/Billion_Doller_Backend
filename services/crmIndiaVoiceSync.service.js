const axios = require("axios");
const { createHash } = require("node:crypto");
const Staff = require("../models/AdminAccount");
const { staffFilter } = require("./crm.service");
const { configured, providerAgentNumber, recordReport, reportDate, reportPhone } = require("./crmIndiaVoice.service");

const endpoint = "https://indiavoice.rpdigitalphone.com/api_v3/call_list_v2";
const pollMs = 60_000;
const historyRefreshMs = 15 * pollMs;
const dayMs = 86_400_000;

function callReport(row, agent, offset, now) {
  if (!row || typeof row.sid_id !== "string" || !/^[1-9]\d{0,24}(?:\.\d{1,12})?$/.test(row.sid_id)) return null;
  if (row.callresult !== "Click-to-call" || String(row.deskphone) !== agent.crmIndiaVoiceDeskphone.replace(/^\*/, "") ||
      reportPhone(row.member_num) !== agent.crmIndiaVoiceAgentNumber) return null;
  const start = reportDate(row.startdatetime, offset);
  const end = reportDate(row.enddatetime, offset);
  const picked = reportDate(row.LegB_Picked_time, offset);
  const answered = row.callstatus === "ANSWER";
  if (!start || !end || end < start || +end > now || +end < now - 7 * dayMs ||
      (answered ? !picked : picked || row.callstatus !== "CANCEL-customer")) return null;
  return { type: "call_report", CallSid: row.sid_id, SourceNumber: row.member_num, DestinationNumber: row.caller_num,
    StartTime: row.startdatetime, EndTime: row.enddatetime, LegB_Start_time: row.LegB_Start_time,
    LegB_Picked_time: answered ? row.LegB_Picked_time : "" };
}

function createSync({ post = axios.post, staff = Staff, save = recordReport, env = process.env, now = Date.now, log = console } = {}) {
  const state = new Map();
  let running = false;
  async function readPage(agent, page, progress) {
    const body = new URLSearchParams({ member_num: providerAgentNumber(agent.crmIndiaVoiceAgentNumber),
      deskphone: agent.crmIndiaVoiceDeskphone.replace(/^\*/, ""), current_page: String(page) });
    const { data } = await post(endpoint, body, { auth: { username: env.BDFX_INDIAVOICE_API_USERNAME.trim(),
      password: env.BDFX_INDIAVOICE_API_PASSWORD }, adapter: "fetch", fetchOptions: { redirect: "error" }, timeout: 20000, maxRedirects: 0, maxContentLength: 1024 * 1024 });
    if (data?.type !== "success" || !Array.isArray(data.result) || Number(data.current_page) !== page ||
        !Number.isSafeInteger(Number(data.total)) || Number(data.total) < 0) throw new Error("Invalid report page");
    const offset = env.BDFX_INDIAVOICE_REPORT_UTC_OFFSET || "+05:30";
    const rows = data.result;
    let saved = 0;
    for (const row of rows) {
      const report = callReport(row, agent, offset, now());
      if (!report) continue;
      const fingerprint = createHash("sha256").update(JSON.stringify(report)).digest("hex");
      if (progress.seen.get(report.CallSid) === fingerprint) continue;
      if (await save(report, offset, agent)) {
        progress.seen.set(report.CallSid, fingerprint);
        if (progress.seen.size > 2500) progress.seen.delete(progress.seen.keys().next().value);
        saved++;
      }
    }
    if (saved || !progress.hasPage) log.info("CRM IndiaVoice call history:", saved, "records reconciled from", rows.length, "rows on page", page);
    progress.hasPage = true;
    // The provider returns 25 rows on each complete page. A changing live first page can overlap the next page.
    return rows.length >= 25 && page * 25 < Number(data.total);
  }

  async function syncAgent(agent) {
    const key = String(agent._id);
    const mapping = agent.crmIndiaVoiceDeskphone + ":" + agent.crmIndiaVoiceAgentNumber;
    let progress = state.get(key);
    if (progress?.mapping !== mapping) {
      progress = { mapping, nextPage: 2, resumeAt: 0, seen: new Map(), hasPage: false };
      state.set(key, progress);
    }
    if (!await readPage(agent, 1, progress)) { progress.nextPage = 2; return; }
    if (now() < progress.resumeAt) return;
    if (await readPage(agent, progress.nextPage, progress)) progress.nextPage++;
    else { progress.nextPage = 2; progress.resumeAt = now() + historyRefreshMs; }
  }

  async function tick() {
    if (running || !configured(env)) return;
    running = true;
    try {
      const agents = await staff.find({ ...staffFilter, crmIndiaVoiceDeskphone: { $type: "string" },
        crmIndiaVoiceAgentNumber: { $type: "string" } }).select("_id crmIndiaVoiceDeskphone crmIndiaVoiceAgentNumber").lean();
      const ids = new Set(agents.map(a => String(a._id)));
      for (const id of state.keys()) if (!ids.has(id)) state.delete(id);
      for (let i = 0; i < agents.length; i += 2) {
        const results = await Promise.allSettled(agents.slice(i, i + 2).map(syncAgent));
        for (const result of results) if (result.status === "rejected") {
          log.warn("CRM IndiaVoice call history unavailable:", result.reason?.response?.status || "request or report format");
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

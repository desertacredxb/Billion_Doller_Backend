const axios = require("axios");

const scheduleUrl = "https://n8n.srv2093676.hstgr.cloud/webhook/bdfx-calling-schedule";
const refreshMs = 60_000;
const retainMs = 6 * 3_600_000;

function dubaiDate(ms) {
  return new Date(ms + 4 * 3_600_000).toISOString().slice(0, 10);
}

function monthDay(day, offset, date) {
  const [year, month] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + offset, date)).toISOString().slice(0, 10);
}

function callingCycle(through, calendar = false) {
  const offset = Number(through.slice(-2)) >= 21 ? 0 : -1;
  return {
    from: calendar ? monthDay(through, 0, 1) : monthDay(through, offset, 21),
    through,
    until: calendar ? monthDay(through, 1, 0) : monthDay(through, offset + 1, 20),
  };
}

async function fetchSchedules(range, token) {
  const url = new URL(scheduleUrl);
  url.search = new URLSearchParams(range).toString();
  const headers = { "X-BDFX-Business-Report-Key": token };
  let data;
  try {
    const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(25000) });
    if (!response.ok) throw new Error("HTTP " + response.status);
    data = await response.json();
  } catch (error) {
    if (error.name !== "TypeError") throw error;
    // Respect the deployment's HTTPS proxy when the native transport cannot connect.
    const response = await axios.get(url.href, { headers, timeout: 25000, maxRedirects: 0, maxContentLength: 256000 });
    data = response.data;
  }
  if (data?.from !== range.from || data.through !== range.through || data.until !== range.until || !Array.isArray(data.employees)) {
    throw new Error("Invalid HR schedule response");
  }
  return data.employees.filter(row => [row?.scheduledDays, row?.scheduledToDate].every(value =>
    Number.isFinite(value) && value >= 0 && value <= 31 && Number.isInteger(value * 2)) &&
    row.scheduledToDate <= row.scheduledDays);
}

function matchedSchedule(agent, schedules) {
  const id = String(agent._id), email = agent.email?.trim().toLowerCase();
  const byId = schedules?.filter(row => row.crmId === id) || [];
  const matches = byId.length ? byId : schedules?.filter(row =>
    email && (row.crmId?.toLowerCase() === email || row.emails?.includes(email))) || [];
  return matches.length === 1 ? matches[0] : null;
}

function scheduledFraction(schedule, day) {
  const planned = schedule?.workdays?.[day];
  return [0, 0.5, 1].includes(planned) ? planned : null;
}

function createCallingScheduleSync({ env = process.env, now = () => Date.now(), load = fetchSchedules, logger = console } = {}) {
  const entries = new Map();
  let syncedDay;
  let syncing = false;

  function refresh(range) {
    const token = env.BDFX_N8N_BUSINESS_REPORT_TOKEN;
    if (!token) return null;
    const time = now();
    for (const [key, entry] of entries) {
      if (!entry.pending && time - entry.nextRead > retainMs) entries.delete(key);
    }
    const key = [range.from, range.through, range.until].join("/");
    if (!entries.has(key)) entries.set(key, { nextRead: 0 });
    const entry = entries.get(key);
    if (!entry.pending && time >= entry.nextRead) {
      entry.nextRead = time + refreshMs;
      entry.pending = Promise.resolve().then(() => load(range, token)).then(employees => {
        entry.lastGood = { employees, fetchedAt: new Date(now()).toISOString() };
        entry.failed = false;
      }).catch(error => {
        entry.failed = true;
        const status = error.response?.status;
        const code = error.cause?.code || error.code;
        const category = /^HTTP \d{3}$/.test(error.message) ? error.message : Number.isInteger(status) ? "HTTP " + status :
          /^[A-Z_0-9]{2,45}$/.test(code || "") ? code : error.name;
        logger.warn("CRM HR schedule unavailable:", category);
      }).finally(() => { entry.pending = null; });
    }
    return entry;
  }

  function snapshot(entry) {
    return entry?.lastGood ? { ...entry.lastGood, stale: !!entry.failed || now() - Date.parse(entry.lastGood.fetchedAt) > 2 * refreshMs } : null;
  }

  async function readSchedule(range) {
    const entry = refresh(range);
    await entry?.pending;
    return snapshot(entry);
  }

  function currentSchedule(range) {
    return snapshot(refresh(range));
  }

  async function refreshToday() {
    if (!env.BDFX_N8N_BUSINESS_REPORT_TOKEN) return;
    const today = dubaiDate(now());
    if (syncing || syncedDay === today) return;
    syncing = true;
    try {
      const reports = await Promise.all([readSchedule(callingCycle(today, true)), readSchedule(callingCycle(today))]);
      if (reports.every(report => report && !report.stale)) {
        syncedDay = today;
        logger.info("CRM HR schedules refreshed for Dubai day", today);
      }
    } finally { syncing = false; }
  }

  return { readSchedule, currentSchedule, refreshToday };
}

module.exports = { ...createCallingScheduleSync(), createCallingScheduleSync, callingCycle, matchedSchedule, scheduledFraction };

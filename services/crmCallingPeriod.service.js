const Staff = require("../models/AdminAccount");
const { asId, CrmError, dubaiDay, staffFilter } = require("./crm.service");
const { confirmedCounts, target } = require("./crmConnected.service");

const firstCycle = "2026-11-21";
const scheduleUrl = "https://n8n.srv2093676.hstgr.cloud/webhook/bdfx-calling-schedule";
const scheduleCache = new Map();

function monthDay(day, offset, date) {
  const [year, month] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + offset, date)).toISOString().slice(0, 10);
}

async function readSchedules(from, through, until) {
  const token = process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN;
  if (!token) return null;
  const url = new URL(scheduleUrl);
  url.search = new URLSearchParams({ from, through, until }).toString();
  const key = url.search;
  for (const [id, entry] of scheduleCache) if (entry.expires <= Date.now()) scheduleCache.delete(id);
  if (scheduleCache.has(key)) return scheduleCache.get(key).result;
  const result = (async () => {
    const response = await fetch(url, {
      headers: { "X-BDFX-Business-Report-Key": token }, redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (data?.from !== from || data.through !== through || data.until !== until || !Array.isArray(data.employees)) return null;
    return data.employees.filter(row => [row?.scheduledDays, row?.scheduledToDate].every(value =>
      Number.isFinite(value) && value >= 0 && value <= 31 && Number.isInteger(value * 2)) &&
      row.scheduledToDate <= row.scheduledDays);
  })().catch(() => null);
  scheduleCache.set(key, { result, expires: Date.now() + 60_000 });
  return result;
}

function matchedSchedule(agent, schedules) {
  const id = String(agent._id), email = agent.email?.trim().toLowerCase();
  const byId = schedules?.filter(row => row.crmId === id) || [];
  const matches = byId.length ? byId : schedules?.filter(row =>
    email && (row.crmId?.toLowerCase() === email || row.emails?.includes(email))) || [];
  return matches.length === 1 ? matches[0] : null;
}

async function callingPeriod(principal, requestedStart, through) {
  if (!through) throw new CrmError(400, "Choose a report date.");
  const last = dubaiDay(through);
  const offset = Number(through.slice(-2)) >= 21 ? 0 : -1;
  const from = monthDay(through, offset, 21), until = monthDay(through, offset + 1, 20);
  if ((requestedStart && requestedStart !== from) || from < firstCycle || through > dubaiDay().day) {
    throw new CrmError(400, "Choose a reporting date from 21 November 2026 through today in Dubai.");
  }
  const team = principal.adminRole === "owner" || principal.permissions.includes("crm_team") ||
    (principal.permissions.includes("crm_view") && !principal.permissions.includes("crm"));
  const self = team ? undefined : [asId(principal.id)];
  const [days, schedules] = await Promise.all([
    confirmedCounts(dubaiDay(from).start, last.end, self), readSchedules(from, through, until),
  ]);
  const totals = new Map();
  for (const { _id, unique, repeats, unresolved } of days) {
    const key = String(_id.agent);
    const counts = totals.get(key) || { connected: 0, unique: 0 };
    counts.connected += unique + repeats + unresolved;
    counts.unique += unique;
    totals.set(key, counts);
  }
  const filter = team ? { $or: [staffFilter, { _id: { $in: [...totals.keys()] } }] } : { _id: self[0] };
  const staff = await Staff.find(filter).select("_id fullName email").sort({ fullName: 1, _id: 1 }).lean();
  const rows = staff.map(agent => {
    const id = String(agent._id), counts = totals.get(id) || { connected: 0, unique: 0 };
    const schedule = matchedSchedule(agent, schedules);
    const monthlyTarget = schedule ? schedule.scheduledDays * target : null;
    return { id, name: agent.fullName || agent.email, ...counts, monthlyTarget,
      pending: schedule ? Math.max(0, monthlyTarget - counts.unique) : null,
      shortToDate: schedule ? Math.max(0, schedule.scheduledToDate * target - counts.unique) : null,
    };
  });
  return { from, through, until, scheduleAvailable: schedules !== null, rows };
}

module.exports = { callingPeriod };

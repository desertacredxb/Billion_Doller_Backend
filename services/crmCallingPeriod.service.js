const axios = require("axios");
const { ownerEmails } = require("./adminPolicy");
const Staff = require("../models/AdminAccount");
const { CrmError, dubaiDay } = require("./crm.service");
const { confirmedCounts } = require("./crmConnected.service");
const { firstCallingDay, readCallingRoster, callingStaff, resolveAliases, dailyCallingTarget, callingMemberships } = require("./crmTargetRoster");
const { deskOf, deskFilter } = require("./crmDeskScope");

const scheduleUrl = "https://n8n.srv2093676.hstgr.cloud/webhook/bdfx-calling-schedule";
const scheduleCache = new Map();
const reportCache = new Map();
const dayMs = 86_400_000;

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
    if (data?.from !== from || data.through !== through || data.until !== until || !Array.isArray(data.employees)) return null;
    return data.employees.filter(row => [row?.scheduledDays, row?.scheduledToDate].every(value =>
      Number.isFinite(value) && value >= 0 && value <= 31 && Number.isInteger(value * 2)) &&
      row.scheduledToDate <= row.scheduledDays);
  })().catch(error => {
    const status = error.response?.status;
    const code = error.cause?.code || error.code;
    const category = /^HTTP \d{3}$/.test(error.message) ? error.message : Number.isInteger(status) ? "HTTP " + status :
      /^[A-Z_0-9]{2,45}$/.test(code || "") ? code : error.name;
    console.warn("CRM HR schedule unavailable:", category);
    return null;
  });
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

const targetFields = ["monthlyTarget", "pending", "targetToDate", "shortToDate", "dayTarget", "dayShort"];

function reportDates(from, until) {
  const days = [];
  const end = Date.parse(until);
  for (let time = Date.parse(from); time <= end; time += dayMs) {
    days.push(new Date(time).toISOString().slice(0, 10));
  }
  return days;
}

function scheduledTargets(days, through, windows, schedule, quota) {
  if (!windows.length) return { monthlyTarget: null, targetToDate: null, dayTarget: null };
  const activeDays = days.filter(day => windows.some(window => window.from <= day && (!window.until || day < window.until)));
  const wholePeriod = !!schedule && activeDays.length === days.length;
  let workdays = 0;
  let workdaysToDate = 0;
  let dayTarget = 0;
  let provisional = false;
  for (const day of activeDays) {
    const planned = schedule?.workdays?.[day];
    const known = [0, 0.5, 1].includes(planned);
    const fraction = known ? planned : 1;
    if (!known && (!wholePeriod || day === through)) provisional = true;
    workdays += fraction;
    if (day <= through) workdaysToDate += fraction;
    if (day === through) dayTarget = fraction * quota;
  }
  return {
    monthlyTarget: (wholePeriod ? schedule.scheduledDays : workdays) * quota,
    targetToDate: (wholePeriod ? schedule.scheduledToDate : workdaysToDate) * quota,
    dayTarget,
    ...(provisional && { provisional }),
  };
}

async function readTeamPeriod(from, through, until, desk) {
  const roster = readCallingRoster();
  const aliases = await resolveAliases(roster.aliases);
  const [days, schedules] = await Promise.all([
    desk ? [] : confirmedCounts(dubaiDay(from).start, dubaiDay(through).end, undefined, aliases),
    readSchedules(from, through, until),
  ]);
  const totals = new Map();
  const emptyCounts = { connected: 0, unique: 0, dayConnected: 0, dayUnique: 0 };
  for (const { _id, unique, repeats, unresolved } of days) {
    const key = String(_id.agent);
    const counts = totals.get(key) || { ...emptyCounts };
    const connected = unique + repeats + unresolved;
    counts.connected += connected;
    counts.unique += unique;
    if (_id.day === through) {
      counts.dayConnected += connected;
      counts.dayUnique += unique;
    }
    totals.set(key, counts);
  }
  const teamDesk = desk || "india";
  const filter = { role: "manager", invitedBy: { $ne: null }, email: { $nin: ownerEmails() }, $or: [
    { "crmCallingMemberships.desk": teamDesk },
    { ...deskFilter(desk), $or: [{ permissions: "crm" }, { _id: { $in: [...totals.keys()] } }] },
  ] };
  const staff = await Staff.find(filter).select("_id fullName email permissions enabled createdAt disabledAt archivedAt crmDesk crmTargets crmCallingMemberships")
    .sort({ fullName: 1, _id: 1 }).lean();
  const eligible = callingStaff(staff, roster, through, aliases, { includeHistory: true });
  const dates = reportDates(from, until);
  const rows = eligible.flatMap(agent => {
    const id = String(agent._id), counts = totals.get(id) || emptyCounts;
    const windows = callingMemberships(agent).filter(window => window.desk === teamDesk && window.from <= through && (!window.until || window.until > from));
    if (!windows.length && !totals.has(id)) return [];
    const schedule = matchedSchedule(agent, schedules);
    const targets = scheduledTargets(dates, through, windows, schedule, dailyCallingTarget(agent));
    const { monthlyTarget, targetToDate, dayTarget } = targets;
    return { id, name: agent.fullName || agent.email, ...counts, ...targets,
      pending: monthlyTarget === null ? null : Math.max(0, monthlyTarget - counts.unique),
      shortToDate: targetToDate === null ? null : Math.max(0, targetToDate - counts.unique),
      dayShort: dayTarget === null ? null : Math.max(0, dayTarget - counts.dayUnique),
    };
  });
  const teamTotals = { ...emptyCounts, monthlyTarget: null, pending: null, shortToDate: null, targetToDate: null,
    dayTarget: null, dayShort: null, scheduled: 0, accounts: rows.length };
  if (!rows.length) for (const key of targetFields) teamTotals[key] = 0;
  for (const row of rows) {
    for (const key of Object.keys(emptyCounts)) teamTotals[key] += row[key];
    if (row.provisional) teamTotals.provisional = true;
    if (row.monthlyTarget !== null && !row.provisional) teamTotals.scheduled++;
    for (const key of targetFields) {
      if (row[key] !== null) teamTotals[key] = (teamTotals[key] || 0) + row[key];
    }
  }
  return { from, through, until, ...(desk && { desk, callRecordsAvailable: false }), scheduleAvailable: schedules !== null, rows, teamTotals };
}

async function callingPeriod(principal, requestedStart, through, period, requestedDesk) {
  if (!through) throw new CrmError(400, "Choose a report date.");
  dubaiDay(through);
  const offset = Number(through.slice(-2)) >= 21 ? 0 : -1;
  if (period !== undefined && period !== "calendar") throw new CrmError(400, "Choose a supported calling period.");
  const calendar = period === "calendar";
  const from = calendar ? monthDay(through, 0, 1) : monthDay(through, offset, 21);
  const until = calendar ? monthDay(through, 1, 0) : monthDay(through, offset + 1, 20);
  if ((requestedStart && requestedStart !== from) || from < firstCallingDay || through > dubaiDay().day) {
    throw new CrmError(400, "Choose a reporting date from 21 November 2026 through today in Dubai.");
  }
  const desk = deskOf(principal, requestedDesk);
  const team = principal.adminRole === "owner" || (!desk && (principal.permissions.includes("crm_team") ||
    (principal.permissions.includes("crm_view") && !principal.permissions.includes("crm"))));
  // All callers share the same team totals. Only report roles receive the team roster.
  const now = Date.now();
  for (const [day, entry] of reportCache) if (entry.expires <= now) reportCache.delete(day);
  const key = (desk || "india") + "/" + from + "/" + through + "/" + until;
  if (!reportCache.has(key)) {
    const result = readTeamPeriod(from, through, until, desk);
    reportCache.set(key, { result, expires: now + 30_000 });
    result.catch(() => { if (reportCache.get(key)?.result === result) reportCache.delete(key); });
  }
  const report = await reportCache.get(key).result;
  return team ? report : { ...report, rows: report.rows.filter(row => row.id === String(principal.id)) };
}

module.exports = { callingPeriod, clearCallingReports: () => reportCache.clear() };

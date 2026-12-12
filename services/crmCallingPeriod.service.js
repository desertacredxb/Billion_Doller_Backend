const { ownerEmails } = require("./adminPolicy");
const Staff = require("../models/AdminAccount");
const Call = require("../models/CrmCall");
const { CrmError, dubaiDay } = require("./crm.service");
const { confirmedCounts } = require("./crmConnected.service");
const { firstCallingDay, readCallingRoster, callingStaff, resolveAliases, dailyCallingTarget, callingMemberships } = require("./crmTargetRoster");
const { SRI_LANKA, deskOf, deskFilter, canViewDeskReports } = require("./crmDeskScope");
const { callingCycle, readSchedule, matchedSchedule, scheduledFraction } = require("./crmCallingSchedule.service");

const reportCache = new Map();
const dayMs = 86_400_000;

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
  let dayProvisional = false;
  for (const day of activeDays) {
    const planned = scheduledFraction(schedule, day);
    const fraction = planned ?? 1;
    if (planned === null && !wholePeriod) provisional = true;
    workdays += fraction;
    if (day <= through) workdaysToDate += fraction;
    if (day === through) {
      dayTarget = fraction * quota;
      dayProvisional = planned === null;
    }
  }
  return {
    monthlyTarget: (wholePeriod ? schedule.scheduledDays : workdays) * quota,
    targetToDate: (wholePeriod ? schedule.scheduledToDate : workdaysToDate) * quota,
    dayTarget,
    ...(provisional && { provisional }),
    ...(dayProvisional && { dayProvisional }),
  };
}

async function readTeamPeriod(from, through, until, desk) {
  const roster = readCallingRoster();
  const aliases = await resolveAliases(roster.aliases);
  const sriLanka = desk === SRI_LANKA;
  const start = dubaiDay(from).start, end = dubaiDay(through).end;
  const [days, scheduleSnapshot, voigerReport] = await Promise.all([
    !desk || sriLanka ? confirmedCounts(start, end, undefined, desk ? [] : aliases, desk) : [],
    readSchedule({ from, through, until }),
    sriLanka ? Call.exists({ kind: "voiger", attempted: true, occurredAt: { $gte: start, $lt: end } }) : null,
  ]);
  const totals = new Map();
  const emptyCounts = { connected: 0, unique: 0, dayConnected: 0, dayUnique: 0 };
  for (const { _id, unique, repeats, unresolved, targetUnique } of days) {
    const key = String(_id.agent);
    const counts = totals.get(key) || { ...emptyCounts };
    const connected = unique + repeats + unresolved;
    counts.connected += connected;
    counts.unique += targetUnique;
    if (_id.day === through) {
      counts.dayConnected += connected;
      counts.dayUnique += targetUnique;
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
    const schedule = matchedSchedule(agent, scheduleSnapshot?.employees);
    const targets = scheduledTargets(dates, through, windows, schedule, dailyCallingTarget(agent));
    const { monthlyTarget, targetToDate, dayTarget } = targets;
    return { id, name: agent.fullName || (desk ? "CRM agent" : agent.email), ...counts, ...targets,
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
    if (row.dayProvisional) teamTotals.dayProvisional = true;
    if (row.monthlyTarget !== null && !row.provisional) teamTotals.scheduled++;
    for (const key of targetFields) {
      if (row[key] !== null) teamTotals[key] = (teamTotals[key] || 0) + row[key];
    }
  }
  return { from, through, until, ...(desk && { desk, callRecordsAvailable: Boolean(voigerReport || days.length) }), scheduleAvailable: !!scheduleSnapshot,
    ...(scheduleSnapshot && { scheduleFetchedAt: scheduleSnapshot.fetchedAt, scheduleStale: scheduleSnapshot.stale }), rows, teamTotals };
}

async function callingPeriod(principal, requestedStart, through, period, requestedDesk) {
  if (!through) throw new CrmError(400, "Choose a report date.");
  dubaiDay(through);
  if (period !== undefined && period !== "calendar") throw new CrmError(400, "Choose a supported calling period.");
  const { from, until } = callingCycle(through, period === "calendar");
  if ((requestedStart && requestedStart !== from) || from < firstCallingDay || through > dubaiDay().day) {
    throw new CrmError(400, "Choose a reporting date from 21 November 2026 through today in Dubai.");
  }
  const deskReports = canViewDeskReports(principal, requestedDesk);
  const desk = deskReports ? requestedDesk : deskOf(principal, requestedDesk);
  const team = deskReports || principal.adminRole === "owner" || (!desk && (principal.permissions.includes("crm_team") ||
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

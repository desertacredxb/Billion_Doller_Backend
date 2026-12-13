const Staff = require("../models/AdminAccount");
const Call = require("../models/CrmCall");
const { CrmError, dubaiDay } = require("./crm.service");
const { confirmedCounts, target } = require("./crmConnected.service");
const { countryDeskIds } = require("./crmDeskScope");
const { readCallingRoster, callingStaff, resolveAliases, callingMemberships } = require("./crmTargetRoster");

function payrollDates(month, today) {
  if (typeof month !== "string" || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new CrmError(400, "Choose a valid Dubai payroll month.");
  }
  const from = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 2, 21)).toISOString().slice(0, 10);
  if (from > today) throw new CrmError(400, "Choose a started Dubai payroll month.");
  const until = month + "-20";
  return { from, through: until < today ? until : today };
}

async function payrollCallReport(month, now = new Date()) {
  const today = dubaiDay(undefined, now).day;
  const { from, through } = payrollDates(month, today);
  const start = dubaiDay(from).start;
  const end = dubaiDay(through).end;
  const roster = readCallingRoster();
  const aliases = await resolveAliases(roster.aliases || []);
  const staff = await Staff.find({
    role: "manager", invitedBy: { $ne: null },
    $or: [{ permissions: "crm" }, { "crmCallingMemberships.0": { $exists: true } }],
  }).select("_id fullName email permissions enabled createdAt disabledAt archivedAt crmDesk crmTargets crmCallingMemberships")
    .sort({ fullName: 1, _id: 1 }).lean();
  const employees = callingStaff(staff, roster, through, aliases, { includeHistory: true }).map(agent => ({
    agent, windows: callingMemberships(agent).filter(window => window.desk === "india" && window.from <= through
      && (!window.until || window.until > from)),
  })).filter(item => item.windows.length);
  const ids = employees.map(({ agent }) => agent._id);
  const active = new Set(ids.map(String));
  const accountAliases = aliases.filter(alias => active.has(String(alias.current)));
  const previous = new Map(accountAliases.map(alias => [String(alias.previous), String(alias.current)]));
  const lookupIds = ids.concat(accountAliases.map(alias => alias.previous));
  const range = { $gte: start, $lt: end };
  const [pickups, coverage] = await Promise.all([
    confirmedCounts(start, end, lookupIds, accountAliases),
    Call.aggregate([
      { $match: { agent: { $in: lookupIds }, kind: "indiavoice", refillDesk: { $nin: countryDeskIds }, $or: [
        { customerAnsweredAt: range }, { customerAnsweredAt: null, occurredAt: range },
      ] } },
      { $group: { _id: { agent: "$agent", day: { $dateToString: {
        date: { $ifNull: ["$customerAnsweredAt", "$occurredAt"] }, timezone: "Asia/Dubai", format: "%Y-%m-%d",
      } } } } },
    ]),
  ]);
  const verified = new Set(coverage.map(({ _id }) => (previous.get(String(_id.agent)) || String(_id.agent)) + "|" + _id.day));
  const counts = new Map(pickups.map(({ _id, targetUnique }) => [String(_id.agent) + "|" + _id.day, targetUnique]));
  return { month, from, through, target, agents: employees.map(({ agent, windows }) => {
    const id = String(agent._id);
    const days = [];
    for (let stamp = Date.parse(from); stamp <= Date.parse(through); stamp += 86_400_000) {
      const day = new Date(stamp).toISOString().slice(0, 10);
      if (!windows.some(window => window.from <= day && (!window.until || day < window.until))) continue;
      const key = id + "|" + day;
      const providerReported = verified.has(key);
      days.push({ day, providerReported, uniqueConnected: providerReported ? counts.get(key) ?? 0 : null });
    }
    return { id, name: agent.fullName || "CRM caller", days };
  }) };
}

module.exports = { payrollCallReport, payrollDates };

const Staff = require("../models/AdminAccount");
const { ownerEmails } = require("./adminPolicy");
const { target } = require("./crmConnected.service");

function readCallingRoster() {
  return JSON.parse(process.env.BDFX_CALLING_REPORT_ROSTER || "{}");
}

function callingStaff(staff, roster, day, aliases = []) {
  const excluded = new Set([...ownerEmails(), ...(roster.excludeEmails || []), ...(roster.aliases || []).map(([previous]) => previous)]);
  const replaced = new Set(aliases.map(({ previous }) => String(previous)));
  return staff.filter(agent => agent.role !== "owner" && !agent.archivedAt && !agent.permissions?.includes("crm_staff") &&
    !excluded.has(agent.email) && !replaced.has(String(agent._id)) && !roster.excludeNames?.includes(agent.fullName?.trim()) &&
    !(agent.crmTargets?.joiningDate > day));
}

async function resolveAliases(pairs = []) {
  if (!pairs.length) return [];
  const staff = await Staff.find({ email: { $in: pairs.flat() } }).select("_id email").lean();
  const ids = new Map(staff.map(person => [person.email, person._id]));
  return pairs.filter(([oldLogin, currentLogin]) => ids.has(oldLogin) && ids.has(currentLogin))
    .map(([oldLogin, currentLogin]) => ({ previous: ids.get(oldLogin), current: ids.get(currentLogin) }));
}

function dailyCallingTarget(agent) {
  return agent.crmTargets?.dailyCalls ?? target;
}

module.exports = { readCallingRoster, callingStaff, resolveAliases, dailyCallingTarget };

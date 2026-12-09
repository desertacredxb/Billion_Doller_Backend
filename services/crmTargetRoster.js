const Staff = require("../models/AdminAccount");
const { ownerEmails } = require("./adminPolicy");
const { target } = require("./crmConnected.service");

function readCallingRoster() {
  const roster = JSON.parse(process.env.BDFX_CALLING_REPORT_ROSTER || "{}");
  const targetPolicies = JSON.parse(process.env.BDFX_CRM_TARGET_POLICIES || "{}");
  if (!targetPolicies || typeof targetPolicies !== "object" || Array.isArray(targetPolicies) ||
      Object.entries(targetPolicies).some(([id, policy]) => !/^[a-f\d]{24}$/.test(id) || !policy ||
        typeof policy !== "object" || Array.isArray(policy) ||
        (policy.teamOnly !== undefined && typeof policy.teamOnly !== "boolean") ||
        (policy.depositIncentiveBps !== undefined && (!Number.isInteger(policy.depositIncentiveBps) ||
          policy.depositIncentiveBps <= 0 || policy.depositIncentiveBps > 10_000)))) {
    throw new Error("Invalid CRM target policies.");
  }
  return { ...roster, targetPolicies };
}

function callingStaff(staff, roster, day, aliases = []) {
  const excluded = new Set([...ownerEmails(), ...(roster.excludeEmails || []), ...(roster.aliases || []).map(([previous]) => previous)]);
  const replaced = new Set(aliases.map(({ previous }) => String(previous)));
  return staff.filter(agent => agent.role !== "owner" && !agent.archivedAt && !agent.permissions?.includes("crm_staff") &&
    !roster.targetPolicies?.[String(agent._id)]?.teamOnly &&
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

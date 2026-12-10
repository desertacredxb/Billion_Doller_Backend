const Staff = require("../models/AdminAccount");
const { ownerEmails } = require("./adminPolicy");
const { target } = require("./crmConnected.service");
const { isCountryDesk } = require("./crmDeskScope");

const firstCallingDay = "2026-11-21";
const dubaiOffset = 4 * 3_600_000;

function dateKey(date) {
  return date && new Date(+new Date(date) + dubaiOffset).toISOString().slice(0, 10);
}

function callingPermission(agent) {
  return agent.permissions?.includes("crm") && !agent.permissions.includes("crm_staff");
}

function callerDesk(agent) {
  return isCountryDesk(agent.crmDesk) ? agent.crmDesk : "india";
}

function currentCallingDesk(agent) {
  return callingPermission(agent) && agent.enabled !== false && !agent.archivedAt ? callerDesk(agent) : null;
}

function callingMemberships(agent) {
  if (Array.isArray(agent.crmCallingMemberships)) return agent.crmCallingMemberships;
  if (!callingPermission(agent)) return [];
  const from = agent.crmTargets?.joiningDate || dateKey(agent.createdAt) || firstCallingDay;
  if (currentCallingDesk(agent)) return [{ desk: callerDesk(agent), from }];
  const until = dateKey(agent.disabledAt || agent.archivedAt);
  return until && from < until ? [{ desk: callerDesk(agent), from, until }] : [];
}

function callingMembershipChange(before, after, day) {
  const previousDesk = currentCallingDesk(before);
  const nextDesk = currentCallingDesk(after);
  if (previousDesk === nextDesk) return null;
  const windows = callingMemberships(before).map(window => ({ ...window }));
  const last = windows.at(-1);
  if (previousDesk && last?.desk === previousDesk && !last.until) {
    if (last.from < day) last.until = day;
    else windows.pop();
  }
  if (nextDesk) {
    const joining = after.crmTargets?.joiningDate;
    const from = joining > day ? joining : day;
    const previous = windows.at(-1);
    if (previous?.desk === nextDesk && previous.until === from) delete previous.until;
    else windows.push({ desk: nextDesk, from });
  }
  return windows;
}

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

function callingStaff(staff, roster, day, aliases = [], { includeHistory = false } = {}) {
  const excluded = new Set([...ownerEmails(), ...(roster.excludeEmails || []), ...(roster.aliases || []).map(([previous]) => previous)]);
  const replaced = new Set(aliases.map(({ previous }) => String(previous)));
  return staff.filter(agent => agent.role !== "owner" &&
    (includeHistory || (!agent.archivedAt && !agent.permissions?.includes("crm_staff") && !(agent.crmTargets?.joiningDate > day))) &&
    !roster.targetPolicies?.[String(agent._id)]?.teamOnly &&
    !excluded.has(agent.email) && !replaced.has(String(agent._id)) && !roster.excludeNames?.includes(agent.fullName?.trim()));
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

module.exports = { firstCallingDay, readCallingRoster, callingStaff, resolveAliases, dailyCallingTarget, callingMemberships, callingMembershipChange };

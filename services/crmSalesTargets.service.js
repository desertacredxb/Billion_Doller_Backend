const Staff = require("../models/AdminAccount");
const User = require("../models/User");
const Broker = require("../models/Broker.model");
const Account = require("../models/account.model");
const Order = require("../models/Order");
const { MIN_DEPOSIT_USD } = require("../config/depositLimits");
const { CrmError, dubaiDay, staffFilter } = require("./crm.service");
const { ownerEmails } = require("./adminPolicy");
const { callingStaff, readCallingRoster } = require("./crmTargetRoster");
const { deskOf, canViewDeskReports } = require("./crmDeskScope");
const { resolveLinks } = require("./crmIbClients.service");
const { liveClients } = require("./businessFinance.service");

const DAY_MS = 86_400_000;
const nameKey = name => String(name || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const validMonth = /^\d{4}-(0[1-9]|1[0-2])$/;
const validStaffId = /^[a-f0-9]{24}$/i;
const timeout = 12_000;

function readPlan(raw = process.env.BDFX_CRM_MONTHLY_TARGETS) {
  if (!raw) return null;
  try {
    const { fromMonth, incentiveCents, minDepositCents = MIN_DEPOSIT_USD * 100, staff } = JSON.parse(raw);
    if (!validMonth.test(fromMonth) || !Number.isSafeInteger(incentiveCents) || incentiveCents <= 0 ||
        !Number.isSafeInteger(minDepositCents) || minDepositCents <= 0 || !Array.isArray(staff) || !staff.length) throw Error();
    const keys = new Set();
    for (const entry of staff) {
      const { name, staffId, joiningDate, metric, monthlyTarget } = entry;
      const key = staffId || nameKey(name);
      if (typeof name !== "string" || !nameKey(name) || keys.has(key) || (staffId && !validStaffId.test(staffId)) ||
          !["ftd", "usd"].includes(metric) || !Number.isSafeInteger(monthlyTarget) || monthlyTarget <= 0) throw Error();
      if (joiningDate !== null) {
        if (typeof joiningDate !== "string") throw Error();
        dubaiDay(joiningDate);
      }
      keys.add(key);
    }
    return { fromMonth, incentiveCents, minDepositCents, staff };
  } catch {
    throw new CrmError(503, "Monthly target settings are unavailable.");
  }
}

function monthRange(day) {
  const [year, month] = day.split("-").map(Number);
  const start = dubaiDay(day.slice(0, 7) + "-01").start;
  const next = new Date(Date.UTC(year, month, 1) - 4 * 3_600_000);
  return { start, next, days: (next - start) / DAY_MS };
}

function salesTarget(entry, month) {
  const joined = entry.joiningDate ? dubaiDay(entry.joiningDate).start : month.start;
  const from = new Date(Math.max(+month.start, +joined));
  const days = Math.max(0, (month.next - from) / DAY_MS);
  return { from, eligibleDays: days, target: entry.metric ? Math.round(entry.monthlyTarget * days / month.days) : null };
}

function matchPlans(entries, accounts) {
  const matched = new Map(), unresolved = [];
  for (const entry of entries) {
    const accountsForEntry = accounts.filter(account => entry.staffId ? String(account._id) === entry.staffId :
      nameKey(account.fullName) === nameKey(entry.name));
    if (accountsForEntry.length !== 1) {
      unresolved.push(entry.name);
      continue;
    }
    const account = accountsForEntry[0];
    const id = String(account._id);
    if (matched.has(id)) {
      if (matched.get(id)) unresolved.push(matched.get(id).entry.name);
      unresolved.push(entry.name);
      matched.set(id, null);
    } else {
      matched.set(id, { id, account, entry });
    }
  }
  return { matched: [...matched.values()].filter(Boolean), unresolved };
}

async function clientAccounts(people, agents) {
  const brokers = await Broker.find({
    status: "approved",
    $or: [
      { email: { $in: agents.map(agent => agent.email) } },
      { _id: { $in: agents.map(agent => agent.crmIbId).filter(Boolean) } },
    ],
  }).collation({ locale: "en", strength: 2 }).select("_id email referralCode").maxTimeMS(timeout).lean();
  const links = resolveLinks(agents, brokers);
  const byBroker = new Map(), byCode = new Map();
  for (const { agent, broker } of links) {
    const id = String(agent._id), brokerId = String(broker._id);
    byBroker.set(brokerId, byBroker.has(brokerId) ? null : id);
    if (broker.referralCode) byCode.set(broker.referralCode, byCode.has(broker.referralCode) ? null : id);
  }
  const allowed = new Set(people.map(row => row.id));
  const brokerIds = links.filter(({ broker }) => allowed.has(byBroker.get(String(broker._id)))).map(({ broker }) => broker._id);
  const referralCodes = [...byCode].filter(([, id]) => allowed.has(id)).map(([code]) => code);
  const users = await User.find({ $or: [
    { referredByIB: { $in: brokerIds } },
    { referredByIB: null, referralCode: { $in: referralCodes } },
    { referredByIB: null, referralCode: { $in: [null, ""] }, crmAssignedAgent: { $in: [...allowed] } },
  ] }).select("_id referredByIB referralCode +crmAssignedAgent").maxTimeMS(timeout).lean();
  const owners = new Map();
  for (const client of users) {
    // Keep the registered referrer ahead of CRM assignment. Each client can credit only one staff member.
    const staff = client.referredByIB ? byBroker.get(String(client.referredByIB)) :
      client.referralCode ? byCode.get(client.referralCode) : String(client.crmAssignedAgent || "");
    if (allowed.has(staff)) owners.set(String(client._id), staff);
  }
  if (!owners.size) return new Map();
  const accounts = await Account.find({ ...liveClients, user: { $in: [...owners.keys()] } })
    .select("_id user accountNo").maxTimeMS(timeout).lean();
  return new Map(accounts.map(account => [String(account.accountNo), {
    accountId: String(account._id), userId: String(account.user), agentId: owners.get(String(account.user)),
  }]));
}

async function depositTotals(orders, accounts, rules, minDepositCents) {
  const totals = new Map([...rules.keys()].map(id => [id, { ftds: 0, cents: 0, unpriced: 0, ftdUnpriced: 0 }]));
  const seen = new Set();
  for await (const order of orders) {
    const linked = accounts.get(String(order.accountNo));
    if (!linked || (order.account && String(order.account) !== linked.accountId)) continue;
    const { userId, agentId } = linked;
    const first = !seen.has(userId);
    seen.add(userId);
    if (order.updatedAt < rules.get(agentId).from) continue;
    const row = totals.get(agentId);
    const amount = Math.round(Number(order.creditedAmount) * 100);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      row.unpriced++;
      if (first) row.ftdUnpriced++;
      continue;
    }
    row.cents += amount;
    if (first && amount >= minDepositCents) row.ftds++;
  }
  return totals;
}

async function reportFor(day, plan, desk) {
  const month = monthRange(day.day);
  const directory = await Staff.find({ ...staffFilter, archivedAt: null, email: { $nin: ownerEmails() } })
    .select("_id fullName email permissions crmIbId crmTargets crmDesk").maxTimeMS(timeout).lean();
  const roster = readCallingRoster();
  const agents = callingStaff(directory.filter(agent => deskOf(agent) === desk), roster, day.day);
  const { matched, unresolved } = matchPlans(plan.staff, directory);
  const legacy = new Map(matched.map(row => [row.id, row.entry]));
  const people = agents.map(account => {
    const id = String(account._id);
    const previous = legacy.get(id);
    const sales = account.crmTargets?.sales?.metric ? account.crmTargets.sales : previous;
    return { id, entry: {
      name: previous?.name || account.fullName || "CRM agent",
      joiningDate: account.crmTargets?.joiningDate ?? previous?.joiningDate ?? null,
      metric: sales?.metric ?? null,
      monthlyTarget: sales?.monthlyTarget ?? null,
    } };
  });
  const rules = new Map(people.map(row => [row.id, salesTarget(row.entry, month)]));
  const accounts = people.length ? await clientAccounts(people, agents) : new Map();
  // The successful portal ledger is ordered over the client's entire history,
  // including after a client has opened more than one live trading account.
  const orders = accounts.size ? Order.find({
    status: "SUCCESS", settlementAttempt: null, accountNo: { $in: [...accounts.keys()] }, updatedAt: { $lt: day.end },
  }).select("accountNo account creditedAmount updatedAt").sort({ updatedAt: 1, _id: 1 }).maxTimeMS(timeout).lean().cursor() : [];
  const totals = await depositTotals(orders, accounts, rules, plan.minDepositCents);
  const rows = people.map(({ id, entry }) => {
    const { eligibleDays, target } = rules.get(id);
    const deposits = totals.get(id);
    const achievement = entry.metric === "ftd" ? deposits.ftds : entry.metric === "usd" ? deposits.cents : null;
    const depositsIncomplete = deposits.unpriced > 0;
    const ftdsIncomplete = deposits.ftdUnpriced > 0;
    const incomplete = entry.metric === "ftd" ? ftdsIncomplete : entry.metric === "usd" && depositsIncomplete;
    const extraFtds = entry.metric === "ftd" ? Math.max(0, deposits.ftds - target) : null;
    const extraDepositCents = entry.metric === "usd" && !incomplete ? Math.max(0, deposits.cents - target) : null;
    const depositIncentiveBps = entry.metric === "usd" ? roster.targetPolicies[id]?.depositIncentiveBps ?? null : null;
    const incentiveCents = incomplete ? null : extraFtds !== null ? extraFtds * plan.incentiveCents :
      depositIncentiveBps !== null ? Math.round(extraDepositCents * depositIncentiveBps / 10_000) : null;
    return {
      id, name: entry.name, joiningDate: entry.joiningDate, eligibleDays, daysInMonth: month.days,
      metric: entry.metric, baseTarget: entry.monthlyTarget, target, achieved: achievement,
      depositCents: deposits.cents, qualifyingFtds: deposits.ftds, depositsIncomplete, ftdsIncomplete,
      short: incomplete || target === null ? null : Math.max(0, target - achievement), incomplete,
      extraFtds, extraDepositCents, depositIncentiveBps, incentiveCents,
    };
  });
  return { rows, unresolved };
}

const cache = new Map();
async function salesTargets(principal, requestedDay, requestedDesk) {
  const today = dubaiDay();
  const day = dubaiDay(requestedDay);
  const deskReports = canViewDeskReports(principal, requestedDesk);
  const desk = deskReports ? requestedDesk : deskOf(principal, requestedDesk);
  if (day.day > today.day) throw new CrmError(400, "Choose a reporting date through today in Dubai.");
  const plan = readPlan();
  if (!plan || day.day.slice(0, 7) < plan.fromMonth) {
    return { configured: !!plan, fromMonth: plan?.fromMonth, day: day.day, ...(desk && { desk }), rows: [] };
  }
  const now = Date.now();
  for (const [key, cached] of cache) if (cached.expires <= now) cache.delete(key);
  const key = (desk || "india") + "/" + day.day;
  if (!cache.has(key)) {
    const result = reportFor(day, plan, desk);
    cache.set(key, { result, expires: now + 45_000 });
    result.catch(() => { if (cache.get(key)?.result === result) cache.delete(key); });
  }
  const report = await cache.get(key).result;
  const owner = principal.adminRole === "owner";
  const viewTeam = deskReports || owner || (!desk && principal.adminRole === "manager" &&
    principal.permissions?.includes("crm") && principal.permissions.includes("crm_sales_team"));
  return { configured: true, fromMonth: plan.fromMonth, day: day.day, ...(desk && { desk }),
    minDepositCents: plan.minDepositCents, rateCents: plan.incentiveCents,
    rows: viewTeam ? report.rows : report.rows.filter(row => row.id === String(principal.id)),
    ...(owner && !desk ? { unresolved: report.unresolved } : {}) };
}

module.exports = { salesTargets, readPlan, monthRange, salesTarget, matchPlans, depositTotals, clearSalesReports: () => cache.clear() };

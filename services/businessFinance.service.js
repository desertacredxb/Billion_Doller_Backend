const Account = require("../models/account.model");
const Withdrawal = require("../models/withdrawal");
const MT5Request = require("../utils/mt5Request");
const { decimal } = require("./bdfxMt5Read.service");

const DAY = 86400000;
const dubaiDay = date => new Date(date.getTime() + 4 * 3600000).toISOString().slice(0, 10);
function periodFor(day, now) {
  const dayStart = new Date(day + "T00:00:00+04:00");
  const weekday = new Date(day + "T00:00:00Z").getUTCDay();
  const weekStart = new Date(dayStart.getTime() - ((weekday + 6) % 7) * DAY);
  return { dayStart, weekStart, end: new Date(Math.min(dayStart.getTime() + DAY, now.getTime())) };
}

const metrics = () => ({ deposits: 0, withdrawals: 0, pnl: 0, bonus: 0, unclassifiedCredits: 0, unpricedPayouts: 0 });
function addDeal(totals, deal) {
  const action = decimal(deal.Action);
  const entry = decimal(deal.Entry);
  const comment = String(deal.Comment || "").trim();
  if (action === null) throw Error("Missing MT5 deal type");
  let metric;
  if (action === 0 || action === 1) {
    if (![0, 1, 2, 3].includes(entry)) throw Error("Unknown trade entry");
    if (entry === 0) return;
    metric = "pnl";
  } else if (action === 6 || ([2, 3].includes(action) && /\bbonus\b/i.test(comment))) {
    metric = "bonus";
  } else if (action === 2 && /^(DEP-|TOP-|deposit\b|manual deposit\b|bank deposit\b)/i.test(comment)) {
    metric = "deposits";
  } else {
    if ([2, 3].includes(action) && !/^(REF-|refund\b|IB\b|commission\b|transfer\b)/i.test(comment)) {
      const credit = decimal(deal.Profit);
      if (credit === null || credit > 0) totals.unclassifiedCredits++;
    }
    return;
  }
  const amount = decimal(deal.Profit);
  if (amount === null || !Number.isSafeInteger(Math.round(amount * 100))) throw Error("Missing MT5 amount");
  totals[metric] += Math.round(amount * 100);
  return metric;
}

// One read-only MT5 connection serves a complete date range. Every page must
// reconcile to the provider's count before its account contributes to either period.
async function withMt5(work, { Request = MT5Request, env = process.env } = {}) {
  if (![env.MT5_SERVER, env.MT5_MANAGER_LOGIN, env.MT5_MANAGER_PASSWORD, env.MT5_BUILD].every(Boolean)) throw Error("MT5 unavailable");
  const conn = new Request(env.MT5_SERVER, 1950);
  const call = (method, args) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { conn.https.destroy(); reject(Error("MT5 timed out")); }, 12000);
    conn[method](...args, (error, result) => {
      clearTimeout(timeout);
      if (error) {
        const code = String(error?.code || error).match(/^(\d{1,6})(?:\s|$)/)?.[1];
        const reason = method === "Auth" ? "MT5 authentication unavailable" : "MT5 deal history unavailable";
        return reject(Error(code ? reason + " (provider " + code + ")" : reason));
      }
      resolve(result?.answer);
    });
  });
  try {
    await call("Auth", [env.MT5_MANAGER_LOGIN, env.MT5_MANAGER_PASSWORD, env.MT5_BUILD, "WebManager"]);
    return await work(async (login, range, onDeal) => {
      const params = { login, from: Math.floor(range.weekStart.getTime() / 1000), to: Math.ceil(range.end.getTime() / 1000) - 1 };
      const answer = await call("DealGetTotal", [params]);
      const count = decimal(answer?.total);
      if (!Number.isSafeInteger(count) || count < 0) throw Error("Incomplete deal count");
      const daily = metrics(), weekly = metrics(), seen = new Set();
      let dailyDepositCount = 0;
      while (seen.size < count) {
        const total = Math.min(250, count - seen.size);
        const page = await call("DealGetPage", [{ ...params, offset: seen.size, total }]);
        if (!Array.isArray(page) || !page.length || page.length > total) throw Error("Incomplete deal history");
        for (const row of page) {
          const time = decimal(row.Time);
          const ticket = String(row.Deal ?? "");
          if (!/^[1-9]\d*$/.test(ticket) || seen.has(ticket) || String(row.Login) !== login ||
              time === null || time < params.from || time > params.to) throw Error("Inconsistent deal history");
          seen.add(ticket);
          const metric = addDeal(weekly, row);
          if (onDeal) onDeal(row, metric);
          if (time * 1000 >= range.dayStart.getTime() && addDeal(daily, row) === "deposits") dailyDepositCount++;
        }
      }
      return { daily, weekly, dailyDepositCount };
    });
  } finally { conn.https.destroy(); }
}

const liveClients = Object.freeze({ accountType: "LIVE", userType: "CLIENT", currency: "USD" });
async function liveTradingIds(accounts) {
  const rows = await accounts.find(liveClients).select("accountNo -_id").lean();
  return rows.map(row => String(row.accountNo));
}
async function paidWithdrawals(range, logins) {
  const completed = { $convert: { input: "$response.completedAt", to: "date", onError: null, onNull: null } };
  const date = { $ifNull: [completed, "$updatedAt"] };
  return Withdrawal.aggregate([
    { $match: { accountNo: { $in: logins }, status: "Completed", updatedAt: { $gte: range.weekStart } } },
    { $project: { date, accountNo: 1, usd: { $cond: [{ $gt: ["$amountUSD", 0] }, "$amountUSD",
      { $cond: [{ $and: [{ $eq: ["$currency", "USD"] }, { $gt: ["$amount", 0] }] }, "$amount", null] }] } } },
    { $match: { date: { $gte: range.weekStart, $lt: range.end } } },
    { $group: { _id: { daily: { $gte: ["$date", range.dayStart] }, login: "$accountNo" }, count: { $sum: 1 }, cents: { $sum: { $round: [{ $multiply: ["$usd", 100] }, 0] } },
      missing: { $sum: { $cond: [{ $eq: ["$usd", null] }, 1, 0] } } } },
    { $project: { _id: "$_id.daily", login: "$_id.login", count: 1, cents: 1, missing: 1 } },
  ]).option({ maxTimeMS: 12000 });
}

async function loadOwners(accounts, logins) {
  const rows = await accounts.find({ ...liveClients, accountNo: { $in: logins } })
    .select("accountNo user").populate({ path: "user", select: "referralCode referredByIB",
      populate: { path: "referredByIB", select: "referralCode user", populate: { path: "user", select: "fullName" } } }).lean();
  const owners = new Map();
  for (const row of rows) {
    const ib = row.user?.referredByIB;
    if (ib?._id) {
      owners.set(String(row.accountNo), { id: String(ib._id), name: String(ib.user?.fullName || ib.referralCode || "").slice(0,110) });
    } else if (row.user && !row.user.referralCode && !ib) {
      owners.set(String(row.accountNo), { id: "direct", name: "Direct clients" });
    }
  }
  return owners;
}

function createFinanceReport({ accounts = Account, read = withMt5, payouts = paidWithdrawals, owners = loadOwners, now = () => new Date() } = {}) {
  const cache = new Map();
  async function collect(report, range) {
    const issues = new Set();
    const note = error => {
      const reason = String(error?.message || "");
      const known = ["MT5 unavailable", "MT5 timed out", "Incomplete deal count", "Incomplete deal history", "Inconsistent deal history",
        "Missing MT5 deal type", "Unknown trade entry", "Missing MT5 amount"];
      issues.add(known.includes(reason) || /^MT5 (?:authentication|deal history) unavailable(?: \(provider \d{1,6}\))?$/.test(reason) ? reason : "MT5 read unavailable");
    };
    report.sourceIssues = [];
    report.dailyChecked = 0;
    let logins;
    try { logins = await liveTradingIds(accounts); }
    catch { report.sourceIssues = ["Live account directory unavailable"]; report.state = "done"; return; }
    report.accounts = logins.length;
    let masterByLogin = new Map();
    try { if (logins.length) masterByLogin = await owners(accounts, logins); } catch { /* Unmapped activity stays visible. */ }
    const groups = new Map();
    const master = login => {
      const ib = masterByLogin.get(String(login)) || { id: "", name: "" };
      if (!groups.has(ib.id)) groups.set(ib.id, { ...ib, dc: 0, dm: 0, pc: 0, pm: 0 });
      return groups.get(ib.id);
    };
    let depositCountsReady = true, payoutCountsReady = true;
    const getPayouts = async () => {
      try {
        for (const group of await payouts(range, logins)) {
          if (group._id) {
            if (!Number.isSafeInteger(group.count) || group.count < 0 || !group.login) payoutCountsReady = false;
            else { const row = master(group.login); row.pc += group.count; row.pm += group.cents; }
          }
          for (const period of group._id ? [report.daily, report.weekly] : [report.weekly]) {
            period.withdrawals += group.cents;
            period.unpricedPayouts += group.missing;
          }
        }
        report.payoutsReady = true;
      } catch { report.payoutsReady = false; }
    };
    const getTrading = async () => {
      try {
        if (logins.length) await read(async readAccount => {
          for (const login of logins) {
            let daily, weekly, dailyDepositCount;
            try {
              ({ daily, weekly, dailyDepositCount } = await readAccount(login, range));
              report.checked++;
            } catch (error) {
              report.failed++; note(error);
              if (+range.weekStart === +range.dayStart) continue;
              // A failure in an earlier day of the week need not block today's ledger.
              try { ({ daily, dailyDepositCount } = await readAccount(login, { ...range, weekStart: range.dayStart })); }
              catch (dailyError) { note(dailyError); continue; }
            }
            const keys = ["deposits", "bonus", "pnl", "unclassifiedCredits"];
            for (const key of keys) {
              report.daily[key] += daily[key];
              if (weekly) report.weekly[key] += weekly[key];
            }
            if (!Number.isSafeInteger(dailyDepositCount) || dailyDepositCount < 0) depositCountsReady = false;
            else if (dailyDepositCount) {
              const row = master(login); row.dc += dailyDepositCount; row.dm += daily.deposits;
            }
            report.dailyChecked++;
          }
        });
        report.tradingReady = report.failed === 0;
      } catch (error) { note(error); report.tradingReady = false; }
      report.dailyTradingReady = report.dailyChecked === logins.length;
    };
    await Promise.all([getPayouts(), getTrading()]);
    report.sourceIssues = [...issues];
    const masters = [...groups.values()];
    const complete = (field, expected) => masters.every(m => Number.isSafeInteger(m[field]) && m[field] >= 0) &&
      masters.reduce((sum, m) => sum + m[field], 0) === expected;
    Object.defineProperty(report, "masterFlow", { value: {
      v: 1, platform: "BDFX", currency: "USD", day: report.day, asOf: report.asOf, masters,
      dep: report.dailyTradingReady && !report.daily.unclassifiedCredits && depositCountsReady && complete("dm", report.daily.deposits),
      paid: report.payoutsReady && !report.daily.unpricedPayouts && payoutCountsReady && complete("pm", report.daily.withdrawals),
    } });
    report.state = "done";
  }
  return function finance(day) {
    const at = now();
    const existing = cache.get(day);
    if (existing && (existing.report.state === "loading" || at - existing.finished < 120000)) return existing.report;
    for (const [key, item] of cache) if (item.report.state === "done" && at - item.finished >= 120000) cache.delete(key);
    if ([...cache.values()].some(item => item.report.state === "loading")) return { state: "waiting" };
    const range = periodFor(day, at);
    const report = { state: "loading", asOf: range.end.toISOString(), day, weekFrom: dubaiDay(range.weekStart),
      accounts: null, checked: 0, failed: 0, tradingReady: false, payoutsReady: false, daily: metrics(), weekly: metrics() };
    const item = { report, finished: null };
    cache.set(day, item);
    void collect(report, range).finally(() => { item.finished = now(); });
    return report;
  };
}

module.exports = { createFinanceReport, periodFor, addDeal, metrics, dubaiDay, withMt5, liveClients, liveTradingIds };

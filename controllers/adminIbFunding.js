const IB = require("../models/Broker.model");
const User = require("../models/User");
const Account = require("../models/account.model");
const Order = require("../models/Order");
const Withdrawal = require("../models/withdrawal");
const { liveClients, withMt5 } = require("../services/businessFinance.service");
const { decimal } = require("../services/bdfxMt5Read.service");

function cents(value) {
  const amount = decimal(value);
  const result = amount !== null && amount > 0 ? Math.round(amount * 100) : null;
  return Number.isSafeInteger(result) ? result : null;
}

function sum(values) {
  if (values.some(value => !Number.isSafeInteger(value))) return null;
  const total = values.reduce((a, b) => a + b, 0);
  return Number.isSafeInteger(total) ? total : null;
}

function cashflow(deposit, withdrawal) {
  return { deposit, withdrawal, net: sum([deposit, withdrawal == null ? null : -withdrawal]) };
}

async function buildReport(clients, accounts, orders, withdrawals, read = withMt5, now = new Date()) {
  const rows = new Map(clients.map(client => [String(client._id), {
    id: String(client._id), name: client.fullName, email: client.email, accounts: [], symbols: new Set(), volume: 0,
  }]));
  const byLogin = new Map();
  for (const account of accounts) {
    const row = rows.get(String(account.user));
    const login = String(account.accountNo);
    row.accounts.push(login);
    byLogin.set(login, { account, row, credits: [], paid: [], deposit: null, tradesReady: false });
  }
  for (const order of orders) {
    const line = byLogin.get(String(order.accountNo));
    if (line && (!order.account || String(order.account) === String(line.account._id))) line.credits.push(cents(order.creditedAmount));
  }
  for (const payout of withdrawals) {
    const line = byLogin.get(String(payout.accountNo));
    if (!line || (payout.userId && String(payout.userId) !== String(line.account.user))) continue;
    line.paid.push(cents(payout.amountUSD) ?? (payout.currency === "USD" ? cents(payout.amount) : null));
  }

  const dubaiMonth = new Date(+now + 4 * 3600000).toISOString().slice(0, 7);
  const range = { weekStart: new Date(0), dayStart: new Date(dubaiMonth + "-01T00:00:00+04:00"), end: now };
  if (byLogin.size) {
    try {
      await read(async get => {
        for (const [login, line] of byLogin) {
          const symbols = new Set();
          let volume = 0;
          let deposited = 0;
          try {
            const { weekly } = await get(login, range, (deal, metric) => {
              if (metric === "deposits" && Number(deal.Profit) > 0) deposited += Math.round(Number(deal.Profit) * 100);
              if (Number(deal.Time) * 1000 < +range.dayStart || ![0, 1].includes(Number(deal.Action))) return;
              const units = decimal(deal.Volume);
              if (!Number.isSafeInteger(units) || units < 0 || !deal.Symbol) { volume = null; return; }
              if (volume !== null) volume += units;
              if (units) symbols.add(String(deal.Symbol));
            });
            const recorded = sum(line.credits.filter(v => v !== null));
            if (!weekly.unclassifiedCredits && Number.isSafeInteger(deposited) && deposited >= recorded &&
                (deposited > 0 || !line.credits.length)) line.deposit = deposited;
            line.tradesReady = Number.isSafeInteger(volume);
            if (line.tradesReady) {
              line.row.volume += volume;
              for (const symbol of symbols) line.row.symbols.add(symbol);
            }
          } catch { /* Only reconciled account histories can supply MT5 totals. */ }
        }
      });
    } catch { /* The independently recorded payments remain available. */ }
  }

  const data = [...rows.values()].map(row => {
    const lines = row.accounts.map(login => byLogin.get(login));
    let paymentRecordsOnly = false;
    const deposits = lines.map(line => {
      if (line.deposit !== null) return line.deposit;
      if (!line.credits.length) return null;
      paymentRecordsOnly = true;
      return sum(line.credits);
    });
    const tradingReady = lines.every(line => line.tradesReady);
    return { id: row.id, name: row.name, email: row.email, accounts: row.accounts,
      ...cashflow(sum(deposits), sum(lines.flatMap(line => line.paid))), paymentRecordsOnly,
      lots: tradingReady ? row.volume / 10000 : null, symbols: tradingReady ? [...row.symbols].sort() : null };
  });
  return { clients: data, totals: cashflow(sum(data.map(r => r.deposit)), sum(data.map(r => r.withdrawal))),
    paymentRecordsOnly: data.some(r => r.paymentRecordsOnly) };
}

const { reportBroker, referralFilter } = require("./ibClientBalance");

async function paymentRecords(accounts) {
  const accountNo = { $in: accounts.map(a => String(a.accountNo)) };
  return Promise.all([
    Order.find({ accountNo, $or: [{ status: "SUCCESS" }, { status: "PARTIALLY_PAID", creditedAmount: { $gt: 0 } }] })
      .select("accountNo account creditedAmount -_id").lean(),
    Withdrawal.find({ accountNo, status: { $in: ["Completed", "SUCCESS"] } })
      .select("accountNo userId currency amount amountUSD -_id").lean(),
  ]);
}

async function fundingFor(ib, includeEmail = true) {
  const referrals = referralFilter(ib);
  const clients = await User.find(referrals).select(includeEmail ? "fullName email" : "fullName").sort({ fullName: 1, _id: 1 }).lean();
  const accounts = await Account.find({ ...liveClients, user: { $in: clients.map(c => c._id) } })
    .select("user accountNo").sort({ accountNo: 1 }).lean();
  const [orders, payouts] = await paymentRecords(accounts);
  return buildReport(clients, accounts, orders, payouts);
}

async function scopedIbFunding(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  try {
    const broker = await reportBroker(req.principal, req.params.ibId);
    if (!broker) return res.sendStatus(403);
    res.json(await fundingFor(broker, req.principal.isAdmin));
  } catch (error) { next(error); }
}

async function reportDirectory(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  if (req.principal.adminRole !== "owner" && !req.principal.permissions?.includes("ib_funding_view")) return res.sendStatus(403);
  try {
    const rows = await IB.find({ status: "approved" }).select("email referralCode").sort({ email: 1 }).lean();
    res.json(rows.map(b => ({ id: String(b._id), email: b.email, code: b.referralCode })));
  } catch (error) { next(error); }
}

async function adminIbFunding(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  const principal = req.principal;
  if (principal?.adminRole !== "owner" && !["clients", "partners", "finance"].every(p => principal?.permissions?.includes(p)))
    return res.status(403).json({ message: "Client, IB and finance access are required for this report." });
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(400).json({ message: "Invalid IB." });
  try {
    const ib = await IB.findById(req.params.id).select("referralCode").lean();
    if (!ib) return res.status(404).json({ message: "IB not found." });
    res.json(await fundingFor(ib));
  } catch (error) { next(error); }
}
module.exports = { adminIbFunding, buildReport, paymentRecords, scopedIbFunding, reportDirectory };

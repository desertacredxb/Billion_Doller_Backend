const User = require("../models/User");
const Account = require("../models/account.model");
const { createMt5ReadService, loginOk } = require("../services/bdfxMt5Read.service");
// The live reader accepts one MT5 request at a time. Queue overlapping admin pages
// and skip a queued lookup if its browser has already left the page.
function createBalanceQueue(read) {
  let tail = Promise.resolve();
  let pending = 0;
  return async function queuedRead(login, disconnected) {
    if (pending >= 20) throw new Error("Balance reader is busy");
    pending++;
    const job = tail.then(() => {
      if (disconnected()) throw new Error("Balance request closed");
      return read({ login, section: "balance" });
    });
    tail = job.catch(() => {});
    try { return await job; }
    finally { pending--; }
  };
}
const readBalance = createBalanceQueue(createMt5ReadService());

async function balanceDirectory(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  const page = Number(req.query.page || 1);
  const search = req.query.search ?? "";
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000 || typeof search !== "string" || search.length > 100) {
    return res.status(400).json({ message: "Enter a valid page or client name." });
  }
  try {
    const term = search.trim();
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const filter = term ? { fullName: { $regex: escaped, $options: "i" } } : {};
    const limit = 20;
    const [rows, total] = await Promise.all([
      User.find(filter).select("_id fullName").sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      User.countDocuments(filter),
    ]);
    return res.json({ rows, total, limit });
  } catch (error) { next(error); }
}

async function clientBalances(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  const { clientId, login } = req.params;
  if (!/^[a-f0-9]{24}$/i.test(clientId) || (login !== undefined && !loginOk(login))) {
    return res.status(400).json({ message: "Invalid client or MT5 account." });
  }
  const scope = { user: clientId, accountType: "LIVE", userType: "CLIENT" };
  if (req.principal?.adminRole === "manager" && !req.principal.permissions?.includes("finance")) scope.currency = "USD";
  try {
    if (login === undefined) {
      const accounts = await Account.find(scope).select("accountNo currency -_id").sort({ accountNo: 1 }).lean();
      return res.json({ accounts });
    }
    const account = await Account.findOne({ ...scope, accountNo: Number(login) }).select("currency -_id").lean();
    if (!account) return res.status(404).json({ message: "Live account not found for this client." });
    try {
      const { balance, checkedAt } = await readBalance(login, () => res.destroyed);
      return res.json({ login, currency: account.currency, balance, checkedAt });
    } catch {
      return res.status(503).json({ message: "Live MT5 balance is unavailable. Try refreshing." });
    }
  } catch (error) { next(error); }
}

module.exports = { balanceDirectory, clientBalances, createBalanceQueue, readBalance };

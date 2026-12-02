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

async function clientBalances(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  const { clientId, login } = req.params;
  if (!/^[a-f0-9]{24}$/i.test(clientId) || (login !== undefined && !loginOk(login))) {
    return res.status(400).json({ message: "Invalid client or MT5 account." });
  }
  const scope = { user: clientId, accountType: "LIVE", userType: "CLIENT" };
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

module.exports = { clientBalances, createBalanceQueue };

const User = require("../models/User");
const IB = require("../models/Broker.model");
const Staff = require("../models/AdminAccount");
const Account = require("../models/account.model");
const { staffFilter } = require("../services/crm.service");
const { liveClients } = require("../services/businessFinance.service");
const { loginOk } = require("../services/bdfxMt5Read.service");
const { readBalance } = require("./adminClientBalance");

function referralFilter(ib) {
  return { $or: [{ referredByIB: ib._id },
    ...(ib.referralCode ? [{ referredByIB: null, referralCode: ib.referralCode }] : [])] };
}

async function reportBroker(p, ibId, brokers = IB, staff = Staff) {
  let filter;
  if (ibId !== undefined) {
    if (!/^[a-f\d]{24}$/i.test(ibId) || !p.isAdmin || (p.adminRole !== "owner" && !p.permissions?.includes("ib_funding_view"))) return null;
    filter = { _id: ibId };
  } else if (p.isAdmin) {
    if (p.adminRole !== "manager" || !p.permissions?.includes("crm")) return null;
    const agent = await staff.findOne({ ...staffFilter, _id: p.id }).select("crmIbId").lean();
    if (!agent?.crmIbId) return null;
    filter = { _id: agent.crmIbId };
  } else {
    filter = { email: p.email, $or: [{ user: p.id }, { user: null }] };
  }
  return brokers.findOne({ ...filter, status: "approved" }).select("referralCode").lean();
}

function createIbBalance({ users = User, brokers = IB, staff = Staff, accounts = Account, read = readBalance } = {}) {
  return async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const { clientId, login } = req.params;
    if (!/^[a-f\d]{24}$/i.test(clientId) || !loginOk(login)) return res.sendStatus(400);
    try {
      const p = req.principal;
      const broker = await reportBroker(p, req.params.ibId, brokers, staff);
      if (!broker) return res.sendStatus(403);
      if (!await users.exists({ _id: clientId, ...referralFilter(broker) }) ||
          !await accounts.exists({ ...liveClients, user: clientId, accountNo: Number(login) })) return res.sendStatus(404);
      try {
        const { balance, checkedAt } = await read(login, () => res.destroyed);
        return res.json({ login, currency: "USD", balance, checkedAt });
      } catch { return res.status(503).json({ message: "Live balance is unavailable." }); }
    } catch (error) { next(error); }
  };
}

module.exports = { reportBroker, referralFilter, createIbBalance, ibClientBalance: createIbBalance() };

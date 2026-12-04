const User = require("../models/User");
const Lead = require("../models/CrmLead");
const Account = require("../models/account.model");
const { liveClients } = require("../services/businessFinance.service");
const { reportBroker, referralFilter } = require("./ibClientBalance");
const { readBalance } = require("./adminClientBalance");
const { buildReport, paymentRecords } = require("./adminIbFunding");

const idPattern = /^[0-9a-f]{24}$/i;
const fail = (status, message) => Object.assign(new Error(message), { status });

async function accountSnapshot(account) {
  const login = String(account.accountNo);
  const [funding, balance] = await Promise.allSettled([
    paymentRecords([account]).then(([orders, payouts]) => buildReport([{ _id: account.user }], [account], orders, payouts)),
    readBalance(login, () => false),
  ]);
  const row = funding.status === "fulfilled" ? funding.value.clients[0] : null;
  const reading = balance.status === "fulfilled" ? balance.value : null;
  return { login, state: "ready", deposit: row?.deposit ?? null, withdrawal: row?.withdrawal ?? null,
    net: row?.net ?? null, paymentRecordsOnly: !!row?.paymentRecordsOnly,
    balance: reading?.balance ?? null, checkedAt: reading?.checkedAt ?? null };
}

// Limit MT5 work across tabs and share only account readings. Authorization is
// re-evaluated before serving a cached figure, including after reassignment.
function createSnapshots(read = accountSnapshot, now = Date.now) {
  const entries = new Map(), queue = [];
  let active = 0;
  function pump() {
    while (active < 2 && queue.length) {
      const { entry, account } = queue.shift();
      active++;
      Promise.resolve().then(() => read(account)).then(value => { entry.value = value; })
        .catch(() => { entry.value = { login: String(account.accountNo), state: "unavailable" }; })
        .finally(() => { entry.until = now() + 60_000; active--; pump(); });
    }
  }
  return account => {
    const key = [account.user, account._id, account.accountNo].join("/");
    const prior = entries.get(key);
    if (prior && prior.until > now()) return prior.value;
    const loading = prior?.value.state === "ready" ? { ...prior.value, refreshing: true } : { login: String(account.accountNo), state: "loading" };
    if (queue.length >= 200) return loading;
    for (const [id, entry] of entries) if (entry.until <= now()) entries.delete(id);
    const entry = { value: loading, until: Infinity };
    entries.set(key, entry); queue.push({ entry, account }); pump();
    return loading;
  };
}

function linkedClient(lead) {
  if (lead.clientId && lead.registrationUserId && String(lead.clientId) !== String(lead.registrationUserId)) return null;
  return lead.clientId || lead.registrationUserId || null;
}

async function financialRows(principal, scope, ids, { leads = Lead, users = User, accounts = Account, broker = reportBroker, snapshot = snapshots } = {}) {
  const staff = principal?.isAdmin === true;
  const permissions = principal?.permissions || [];
  const broad = staff && (principal.adminRole === "owner" || permissions.some(p => ["finance", "client_balances"].includes(p)));
  const agent = staff && principal.adminRole === "manager" && permissions.includes("crm");
  const bindings = new Map();
  const conflicts = new Set();
  if (scope === "ib" || scope === "portal") {
    if (scope === "portal" ? staff || !principal?.id : !staff) throw fail(403, "IB access required.");
    let filter;
    if (scope === "ib" && broad) {
      filter = {};
    } else {
      const ib = await broker(principal);
      if (!ib) throw fail(403, "Linked IB access required.");
      filter = referralFilter(ib);
    }
    for (const u of await users.find({ _id: { $in: ids }, ...filter }).select("_id").lean()) bindings.set(String(u._id), String(u._id));
  } else if (scope === "leads") {
    if (!broad && !agent) throw fail(403, "Assigned lead access required.");
    const rows = await leads.find({ _id: { $in: ids }, ...(!broad ? { assignedTo: principal.id } : {}) })
      .select("clientId registrationUserId phone assignedAt").lean();
    const legacy = rows.filter(l => !l.clientId && !l.registrationUserId && l.assignedAt && l.phone);
    const matches = legacy.length ? await users.find({ isVerified: true, phone: { $in: legacy.map(l => l.phone) } })
      .select("_id phone createdAt").lean() : [];
    const byPhone = new Map();
    for (const u of matches) byPhone.set(u.phone, byPhone.has(u.phone) ? null : u);
    const allowed = broad ? null : new Set((await users.find({
      _id: { $in: rows.map(linkedClient).filter(Boolean).concat(matches.map(u => u._id)) },
      $or: [{ crmAssignedAgent: principal.id }, { crmAssignedAgent: null }],
    }).select("_id").lean()).map(u => String(u._id)));
    for (const l of rows) {
      let id = linkedClient(l);
      if (!id && l.clientId && l.registrationUserId) { conflicts.add(String(l._id)); continue; }
      if (!id && !l.clientId && !l.registrationUserId && l.assignedAt) {
        const u = byPhone.get(l.phone);
        if (u && u.createdAt >= l.assignedAt) id = u._id;
      }
      if (!id || !allowed || allowed.has(String(id))) bindings.set(String(l._id), id ? String(id) : null);
    }
  } else if (scope === "users") {
    if (!broad && !agent) throw fail(403, "Client financial access required.");
    const filter = { _id: { $in: ids } };
    if (!broad) {
      const own = await leads.find({ assignedTo: principal.id, $or: [{ clientId: { $in: ids } }, { registrationUserId: { $in: ids } }] })
        .select("clientId registrationUserId").lean();
      filter.$or = [{ crmAssignedAgent: principal.id }, { crmAssignedAgent: null, _id: { $in: own.map(linkedClient).filter(Boolean) } }];
    }
    for (const u of await users.find(filter).select("_id").lean()) bindings.set(String(u._id), String(u._id));
  } else throw fail(400, "Choose a supported client list.");
  const owners = [...new Set([...bindings.values()].filter(Boolean))];
  const list = owners.length ? await accounts.find({ ...liveClients, user: { $in: owners } }).select("_id user accountNo").sort({ accountNo: 1 }).lean() : [];
  const byClient = new Map();
  for (const a of list) {
    const id = String(a.user);
    if (!byClient.has(id)) byClient.set(id, []);
    byClient.get(id).push(snapshot(a));
  }
  return Object.fromEntries(ids.map(id => [id, bindings.has(id)
    ? { accounts: byClient.get(bindings.get(id)) || [] } : conflicts.has(id) ? { unavailable: true } : { restricted: true }]));
}

const snapshots = createSnapshots();
async function respond(req, res, next, portal) {
  res.set("Cache-Control", "private, no-store");
  const raw = typeof req.query.ids === "string" ? req.query.ids.split(",") : [];
  if (!raw.length || raw.length > 80 || !raw.every(id => idPattern.test(id))) return res.status(400).json({ message: "Select up to 80 valid records." });
  try {
    res.json(await financialRows(req.principal, portal ? "portal" : req.query.scope, [...new Set(raw.map(id => id.toLowerCase()))]));
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    next(error);
  }
}

module.exports = { financialRows, createSnapshots, staffFinancials: (req, res, next) => respond(req, res, next, false),
  portalFinancials: (req, res, next) => respond(req, res, next, true) };

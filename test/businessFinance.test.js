const test = require("node:test");
const assert = require("node:assert/strict");
const { createFinanceReport, periodFor, metrics, addDeal } = require("../services/businessFinance.service");
const { createController } = require("../controllers/operationsController");

test("Dubai financial periods include Monday through the selected day and stop at the snapshot", () => {
  const at = new Date("2026-12-02T15:25:08Z");
  const wed = periodFor("2026-12-02", at);
  assert.equal(wed.weekStart.toISOString(), "2026-11-29T20:00:00.000Z");
  assert.equal(wed.dayStart.toISOString(), "2026-12-01T20:00:00.000Z");
  assert.equal(wed.end.getTime(), at.getTime());
  assert.equal(periodFor("2026-11-29", at).end.toISOString(), "2026-11-29T20:00:00.000Z");
});

test("realized P&L keeps client signs and separates cash, tagged credit, bonus reversal and floating activity", () => {
  const values = metrics();
  const deal = (Action, Entry, Profit, Comment) => addDeal(values, { Action, Entry, Profit, Comment });
  deal(0, 0, 123); deal(0, 1, -13); deal(1, 2, 2.05); deal(1, 3, 1);
  deal(2, 0, 100, "DEP-example"); deal(2, 0, 5, "TOP-example");
  deal(6, 0, 30); deal(3, 0, 2.25, "deposit bonus"); deal(6, 0, -5);
  deal(2, 0, 10, "REF-example"); deal(2, 0, 5, ""); deal(2, 0, -5, "withdrawal");
  assert.deepEqual(values, { deposits: 10500, withdrawals: 0, pnl: -995, bonus: 2725, unclassifiedCredits: 1, unpricedPayouts: 0 });
  assert.throws(() => deal(1, 1, null));
  assert.throws(() => deal(1, 8, 10));
});

test("polls share one calculation, paid withdrawals stay separate, failed MT5 is never a zero total", async () => {
  let release, reads = 0;
  const accounts = { find(filter) { assert.deepEqual(filter, { accountType: "LIVE", userType: "CLIENT", currency: "USD" }); return { select() { return this; }, lean: async () => [{ accountNo: 10001 }, { accountNo: 10002 }] }; } };
  const report = createFinanceReport({ accounts, now: () => new Date("2026-12-02T15:25:08Z"),
    payouts: async (_range, logins) => {
      assert.deepEqual(logins, ["10001", "10002"]);
      return [{ _id: true, cents: 2500, missing: 1 }, { _id: false, cents: 1000, missing: 0 }];
    },
    read: async work => { reads++; await new Promise(done => { release = done; }); return work(async login => {
      if (login === "10002") throw Error("Missing feed");
      return { daily: { ...metrics(), pnl: 555 }, weekly: { ...metrics(), pnl: 333 } };
    }); } });
  assert.equal(report("2026-12-02").state, "loading");
  assert.equal(report("2026-12-02").state, "loading");
  assert.equal(report("2026-12-01").state, "waiting");
  await new Promise(setImmediate); release(); await new Promise(setImmediate);
  const current = report("2026-12-02");
  assert.deepEqual([current.state, current.tradingReady, current.checked, current.failed, reads], ["done", false, 1, 1, 1]);
  assert.equal(current.daily.withdrawals, 2500); assert.equal(current.weekly.withdrawals, 3500);
  assert.equal(current.weekly.unpricedPayouts, 1); assert.equal(current.payoutsReady, true);
});

test("reports-only staff cannot start or retrieve finance jobs, including cached totals", async () => {
  const ctl = createController({ finance: () => assert.fail("job was started") });
  const res = { status(code) { this.code = code; return this; }, json() {} };
  await ctl.finance({ principal: { adminRole: "manager", permissions: ["reports"] }, query: {} }, res, assert.fail);
  assert.equal(res.code, 403);
});

test("the MT5 reader checks all pages and attributes each deal to its Dubai day before publishing", async () => {
  const { withMt5 } = require("../services/businessFinance.service");
  const range = periodFor("2026-12-02", new Date("2026-12-02T12:00:00Z"));
  const at = range.dayStart.getTime() / 1000;
  const rows = [
    { Login: "12345", Deal: "10", Time: at - 1, Action: 0, Entry: 1, Profit: "-4.00" },
    { Login: "12345", Deal: "11", Time: at, Action: 1, Entry: 1, Profit: "2.25" },
  ];
  let destroyed = 0;
  class Request {
    constructor() { this.https = { destroy() { destroyed++; } }; }
    Auth(...args) { args.at(-1)(null); }
    DealGetTotal(params, cb) {
      assert.equal(params.from, range.weekStart.getTime() / 1000); assert.equal(params.to, range.end.getTime() / 1000 - 1);
      cb(null, { answer: { total: "2" } });
    }
    DealGetPage(params, cb) { cb(null, { answer: [rows[params.offset]] }); }
  }
  const read = () => withMt5(get => get("12345", range), { Request, env: { MT5_SERVER: "example.invalid", MT5_MANAGER_LOGIN: "test", MT5_MANAGER_PASSWORD: "test", MT5_BUILD: "test" } });
  const result = await read();
  assert.equal(result.daily.pnl, 225); assert.equal(result.weekly.pnl, -175);
  rows[1].Deal = rows[0].Deal;
  await assert.rejects(read, /Inconsistent/);
  assert.equal(destroyed, 2);
});

test("daily IB cash matches live USD totals and preserves unmapped accounts", async () => {
  const accounts = { find: () => ({ select() { return this; }, lean: async () => [{ accountNo: 111 }, { accountNo: 222 }] }) };
  const report = createFinanceReport({ accounts, owners: async () => new Map([["111", { id: "ib-5", name: "IB Five" }]]),
    read: async work => work(async login => ({ daily: { ...metrics(), deposits: login === "111" ? 1000 : 300 },
      weekly: metrics(), dailyDepositCount: 1 })),
    payouts: async () => [{ _id: true, login: "111", count: 1, cents: 500, missing: 0 }],
    now: () => new Date("2026-12-02T15:25:08Z") });
  const result = report("2026-12-02"); await new Promise(setImmediate);
  assert.equal(result.masterFlow.dep, true); assert.equal(result.masterFlow.paid, true);
  assert.equal(result.daily.deposits, 1300); assert.equal(result.daily.withdrawals, 500);
  assert.deepEqual(result.masterFlow.masters.find(m => m.id === "ib-5"), { id: "ib-5", name: "IB Five", dc: 1, dm: 1000, pc: 1, pm: 500 });
  assert.equal(result.masterFlow.masters.find(m => !m.id).dm, 300);
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(result)), "masterFlow"), false);
});

test("a verified Dubai day can be reported while an earlier weekly date is unavailable", async () => {
  const accounts = { find: () => ({ select() { return this; }, lean: async () => [{accountNo: 7890}] }) };
  const finance = createFinanceReport({ accounts, owners: async () => new Map(), payouts: async () => [],
    now: () => new Date("2026-12-03T09:00:00Z"), read: work => work(async (login, period) => {
      if (+period.dayStart !== +period.weekStart) throw Error("Incomplete deal history");
      return { daily: { ...metrics(), deposits: 3000 }, dailyDepositCount: 1 };
    }) });
  const snapshot = finance("2026-12-03"); await new Promise(setImmediate);
  assert.equal(snapshot.tradingReady, false); assert.equal(snapshot.dailyTradingReady, true);
  assert.equal(snapshot.daily.deposits, 3000); assert.equal(snapshot.masterFlow.dep, true);
  assert.deepEqual(snapshot.sourceIssues, ["Incomplete deal history"]);
});

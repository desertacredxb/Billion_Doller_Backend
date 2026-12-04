const test = require("node:test");
const assert = require("node:assert/strict");
const { buildReport, adminIbFunding } = require("../controllers/adminIbFunding");
const { addDeal, metrics } = require("../services/businessFinance.service");
const clients = ["a", "b", "c"].map(id => ({ _id: id, fullName: id, email: id + "@example.invalid" }));
const accounts = [{ _id: "x", user: "a", accountNo: 10001 }, { _id: "y", user: "a", accountNo: 10002 }, { _id: "z", user: "b", accountNo: 10003 }];
const now = new Date("2026-04-10T12:00:00Z");
function ledger(history) {
  return work => work(async (login, range, onDeal) => {
    assert.equal(+range.weekStart, 0);
    const weekly = metrics();
    for (const item of history[login] || []) {
      const deal = { Time: +now/1000 - 60, Action: 2, ...item };
      onDeal(deal, addDeal(weekly, deal));
    }
    return { weekly };
  });
}

test("live USD funding sums per trading ID and IB, preserving negative net and real zeroes", async () => {
  const report = await buildReport(clients, accounts,
    [{ accountNo: "10001", account: "x", creditedAmount: 100 }],
    [{ accountNo: "10001", userId: "a", amountUSD: 120, amount: 10500, currency: "INR" },
      { accountNo: "10003", currency: "USD", amount: 50 }, { accountNo: "10003", userId: "other", amountUSD: 1000 }],
    ledger({ 10001: [{ Comment: "DEP-test", Profit: 100 }, { Comment: "Bonus", Profit: 100 }, { Comment: "Deposit/Withdrawal", Profit: -120 }],
      10002: [{ Comment: "manual deposit", Profit: 5.25 }, { Action: 0, Entry: 0, Symbol: "TEST", Volume: 5000 }],
      10003: [{ Comment: "TOP-test", Profit: 200 }] }), now);
  assert.deepEqual(report.totals, { deposit: 30525, withdrawal: 17000, net: 13525 });
  assert.equal(report.clients[0].net, -1475);
  assert.deepEqual(report.clients[0].accounts, ["10001", "10002"]);
  assert.deepEqual(report.clients[0].symbols, ["TEST"]);
  assert.equal(report.clients[0].lots, 0.5);
  assert.equal(report.clients[2].net, 0);
  assert.equal(report.paymentRecordsOnly, false);
});

test("an incomplete history uses labelled credited USD once, and missing prices stay unknown", async () => {
  const read = async () => { throw Error("unavailable"); };
  const result = await buildReport(clients, [accounts[0],accounts[2]],
    [{ accountNo: "10001", creditedAmount: 100 }, { accountNo: "10001", account: "other", creditedAmount: 200 }],
    [{ accountNo: "10001", currency: "INR", amount: 8876 }], read, now);
  assert.equal(result.clients[0].deposit, 10000);
  assert.equal(result.clients[0].withdrawal, null);
  assert.equal(result.clients[0].net, null);
  assert.equal(result.clients[1].deposit, null);
  assert.equal(result.clients[1].lots, null);
  assert.equal(result.totals.deposit, null);
  assert.equal(result.paymentRecordsOnly, true);
});

test("unpriced successful legacy orders are never silently counted as zero", async () => {
  const result = await buildReport(clients, [accounts[0]], [{ accountNo: "10001" }], [], ledger({}), now);
  assert.equal(result.clients[0].deposit, null);
  assert.equal(result.totals.net, null);
});

test("a staff member without existing finance rights cannot load an IB funding report", async () => {
  const res = { set() {}, status(code) { this.code=code;return this; }, json() {} };
  await adminIbFunding({ principal: { adminRole: "manager", permissions: ["partners", "clients"] } }, res, assert.fail);
  assert.equal(res.code, 403);
});

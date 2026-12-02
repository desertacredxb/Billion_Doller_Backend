const test = require("node:test");
const assert = require("node:assert/strict");
const Account = require("../models/account.model");
const { clientBalances } = require("../controllers/adminClientBalance");
const { permissionForRequest } = require("../services/adminPolicy");
const clientId = "111111111111111111111111";

function response() {
  return { set() { return this; }, status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
}

test("client balance lists only live client accounts and exposes only the login and currency", async t => {
  const accounts = [{ accountNo: 123456, currency: "USD" }];
  t.mock.method(Account, "find", scope => {
    assert.deepEqual(scope, { user: clientId, accountType: "LIVE", userType: "CLIENT" });
    return { select(fields) { assert.equal(fields, "accountNo currency -_id"); return this; }, sort() { return this; }, lean: async () => accounts };
  });
  const res = response();
  await clientBalances({ params: { clientId } }, res, assert.fail);
  assert.deepEqual(res.data, { accounts });
  assert.equal(permissionForRequest({ method: "GET", originalUrl: "/api/mt5/clients/" + clientId + "/balances" }), "finance");
});

test("a valid trading login belonging to another client cannot produce a balance", async t => {
  t.mock.method(Account, "findOne", scope => {
    assert.deepEqual(scope, { user: clientId, accountType: "LIVE", userType: "CLIENT", accountNo: 123456 });
    return { select() { return this; }, lean: async () => null };
  });
  const res = response();
  await clientBalances({ params: { clientId, login: "123456" } }, res, assert.fail);
  assert.equal(res.code, 404);
  assert.equal(Object.hasOwn(res.data, "balance"), false);
});

test("parallel admin pages read balances in turn and cancelled rows never reach MT5", async () => {
  const { createBalanceQueue } = require("../controllers/adminClientBalance");
  const calls = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const read = createBalanceQueue(async ({ login, section }) => {
    assert.equal(section, "balance");
    calls.push(login);
    if (login === "10001") { await blocked; throw new Error("MT5 unavailable"); }
    return { balance: 0 };
  });
  const first = assert.rejects(read("10001", () => false), /unavailable/);
  let disconnected = false;
  const skipped = assert.rejects(read("10002", () => disconnected), /closed/);
  const third = read("10003", () => false);
  await new Promise(setImmediate);
  assert.deepEqual(calls, ["10001"]);
  disconnected = true;
  release();
  await Promise.all([first, skipped]);
  assert.deepEqual(await third, { balance: 0 });
  assert.deepEqual(calls, ["10001", "10003"]);
});

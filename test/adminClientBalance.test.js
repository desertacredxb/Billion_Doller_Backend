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

const test = require("node:test");
const assert = require("node:assert/strict");
const { financialRows, createSnapshots } = require("../controllers/clientFinancials");
const { liveClients } = require("../services/businessFinance.service");

const owner = { isAdmin: true, adminRole: "owner", id: "owner" };
const agent = { isAdmin: true, adminRole: "manager", id: "agent", permissions: ["crm", "crm_assign"] };
const query = rows => ({ select() { return this; }, sort() { return this; }, async lean() { return rows; } });
const snapshot = a => ({ login: String(a.accountNo), balance: 1, deposit: 3000, withdrawal: 4000, net: -1000, state: "ready" });

test("assigned clients use the receiving agent and only live USD client accounts, per login", async () => {
  let accountReads = 0;
  const data = await financialRows(agent, "users", ["mine", "other", "pending"], {
    leads: { find(f) { assert.equal(f.assignedTo, "agent"); return query([]); } },
    users: { find(f) {
      assert.deepEqual(f.$or[0], { crmAssignedAgent: "agent" });
      assert.equal(f.$or[1].crmAssignedAgent, null);
      return query([{ _id: "mine" }, { _id: "pending" }]);
    } },
    accounts: { find(f) {
      assert.deepEqual(f, { ...liveClients, user: { $in: ["mine", "pending"] } }); accountReads++;
      return query([{ user: "mine", accountNo: 1001 }, { user: "mine", accountNo: 1002 }]);
    } }, snapshot,
  });
  assert.equal(accountReads, 1);
  assert.deepEqual(data.mine.accounts.map(a => [a.login, a.net]), [["1001", -1000], ["1002", -1000]]);
  assert.deepEqual(data.pending, { accounts: [] });
  assert.deepEqual(data.other, { restricted: true });
});

test("lead identities respect stable client links, legacy signup timing and conflicting links", async () => {
  const at = new Date(2026, 0, 1);
  const data = await financialRows(owner, "leads", ["linked", "legacy", "early", "conflict"], {
    leads: { find() { return query([{ _id: "linked", registrationUserId: "one" }, { _id: "legacy", phone: "p", assignedAt: at },
      { _id: "early", phone: "q", assignedAt: at }, { _id: "conflict", registrationUserId: "a", clientId: "b" }]); } },
    users: { find(f) { assert.equal(f.isVerified, true); return query([{ _id: "two", phone: "p", createdAt: at },
      { _id: "wrong", phone: "q", createdAt: new Date(2025,0,1) }]); } },
    accounts: { find(f) { assert.deepEqual(f.user.$in, ["one", "two"]); return query([{ user: "two", accountNo: 1001 }]); } }, snapshot,
  });
  assert.equal(data.legacy.accounts[0].login, "1001");
  assert.deepEqual(data.early.accounts, []);
  assert.deepEqual(data.conflict, { unavailable: true });
});

test("an IB's rows are referral-scoped and desk assignment permission alone cannot read financials", async () => {
  await assert.rejects(financialRows({ ...agent, permissions: ["crm_assign"] }, "users", ["mine"]), { status: 403 });
  await assert.rejects(financialRows({ ...agent, isAdmin: false }, "leads", ["mine"]), { status: 403 });
  const data = await financialRows({ id: "partner", isAdmin: false }, "portal", ["u","outside"], {
    broker: async () => ({ _id: "ib", referralCode: "ref" }),
    users: { find(f) { assert.deepEqual(f.$or, [{ referredByIB: "ib" }, { referredByIB: null, referralCode: "ref" }]); return query([{ _id: "u" }]); } },
    accounts: { find(f) { assert.deepEqual(f.user.$in, ["u"]); return query([]); } }, snapshot,
  });
  assert.deepEqual(data.outside, { restricted: true });
});

test("concurrent pages share an account read and a reused login cannot inherit another client's amounts", async () => {
  let reads = 0;
  const get = createSnapshots(async account => { reads++; return snapshot(account); });
  const account = { user: "a", _id: "acc", accountNo: 1001 };
  assert.equal(get(account).state, "loading"); assert.equal(get(account).state, "loading");
  await new Promise(setImmediate); assert.equal(get(account).net, -1000); assert.equal(reads, 1);
  assert.equal(get({ ...account, user: "b" }).state, "loading");
});

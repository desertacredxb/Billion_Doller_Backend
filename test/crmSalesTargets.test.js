const test = require("node:test");
const assert = require("node:assert/strict");
const Staff = require("../models/AdminAccount");
const User = require("../models/User");
const Broker = require("../models/Broker.model");
const Account = require("../models/account.model");
const Order = require("../models/Order");
const { salesTargets, readPlan, monthRange, salesTarget, matchPlans, clearSalesReports } = require("../services/crmSalesTargets.service");

const id = value => value.toString(16).padStart(24, "0");
const caller = { _id: id(1), fullName: "Asha Caller", email: "asha@example.test" };
const other = { _id: id(2), fullName: "Sam Caller", email: "sam@example.test" };
const referral = { _id: id(3), email: caller.email, referralCode: "asha-test" };
const ftd = { name: caller.fullName, joiningDate: "2026-12-07", metric: "ftd", monthlyTarget: 25 };
const deposit = { name: other.fullName, joiningDate: "2026-11-21", metric: "usd", monthlyTarget: 2_500_000 };

test("monthly goals use Dubai calendar days starting with the joining date", () => {
  const december = monthRange("2026-12-08");
  assert.equal(december.next.toISOString(), "2026-12-31T20:00:00.000Z");
  assert.deepEqual(salesTarget(ftd, december), {
    from: new Date("2026-12-06T20:00:00.000Z"), eligibleDays: 25, target: 20,
  });
  assert.equal(salesTarget({ ...deposit, joiningDate: "2026-12-07" }, december).target, 2_016_129);
  assert.equal(salesTarget(ftd, monthRange("2027-01-09")).target, 25);
  assert.equal(salesTarget(ftd, monthRange("2026-11-22")).target, 0);
  assert.equal(salesTarget({ ...ftd, joiningDate: null }, december).target, 25);
  assert.throws(() => readPlan(JSON.stringify({ fromMonth: "2026-12", incentiveCents: 500, staff: [
    { ...ftd, joiningDate: "2026-12-32" },
  ] })), { status: 503 });
});

test("an ambiguous staff name never assigns a financial target to the wrong account", () => {
  const duplicate = { ...caller, _id: id(4) };
  assert.deepEqual(matchPlans([ftd], [caller, duplicate]), { matched: [], unresolved: [ftd.name] });
  const result = matchPlans([{ ...ftd, staffId: caller._id }], [caller, duplicate]);
  assert.equal(result.matched[0].id, caller._id);
  assert.deepEqual(result.unresolved, []);
});

test("qualifying first settled deposits drive prorated shortfalls and incentives only for authorized staff", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-08T10:00:00Z") });
  const old = process.env.BDFX_CRM_MONTHLY_TARGETS;
  const oldPolicies = process.env.BDFX_CRM_TARGET_POLICIES;
  process.env.BDFX_CRM_MONTHLY_TARGETS = JSON.stringify({
    fromMonth: "2026-12", incentiveCents: 500, minDepositCents: 5000, staff: [ftd, deposit],
  });
  t.after(() => {
    if (old === undefined) delete process.env.BDFX_CRM_MONTHLY_TARGETS;
    else process.env.BDFX_CRM_MONTHLY_TARGETS = old;
    if (oldPolicies === undefined) delete process.env.BDFX_CRM_TARGET_POLICIES;
    else process.env.BDFX_CRM_TARGET_POLICIES = oldPolicies;
    clearSalesReports();
  });

  function query(rows) {
    return {
      select() { return this; }, collation() { return this; }, maxTimeMS() { return this; },
      sort() { return this; }, lean() { return this; }, cursor() { return rows; },
      then(resolve) { resolve(rows); },
    };
  }

  const clients = Array.from({ length: 27 }, (_, i) => ({
    _id: id(100 + i),
    ...(i === 26 ? { crmAssignedAgent: other._id } : { referredByIB: referral._id, crmAssignedAgent: other._id }),
  }));
  const accounts = clients.map((client, i) => ({ _id: id(200 + i), user: client._id, accountNo: 31000 + i }));
  accounts.push({ _id: id(240), user: clients[0]._id, accountNo: 31100 });
  const orders = clients.map((_, i) => ({
    accountNo: String(31000 + i), account: accounts[i]._id,
    creditedAmount: i === 24 ? 49.99 : 50, updatedAt: new Date("2026-12-08T07:00:00Z"),
  }));
  orders[25].creditedAmount = 5;
  // A customer's earlier settled deposit remains first across all accounts and months.
  orders.unshift({ accountNo: "31100", account: id(240), creditedAmount: 50, updatedAt: new Date("2026-11-30T10:00:00Z") });
  orders.push({ accountNo: "31001", account: accounts[1]._id, creditedAmount: 100, updatedAt: new Date("2026-12-08T08:00:00Z") });

  const newCaller = { _id: id(5), fullName: "New Caller", email: "new@example.test",
    crmTargets: { dailyCalls: 75, joiningDate: "2026-12-08", sales: { metric: "ftd", monthlyTarget: 12 } } };
  const waitingCaller = { _id: id(6), fullName: "Waiting Caller", email: "waiting@example.test" };
  const itManager = { _id: id(7), fullName: "IT manager", email: "it@example.test", permissions: ["crm", "crm_staff"] };
  const sriLankaCaller = { _id: id(8), fullName: "Sri Lanka caller", email: "lk-caller@example.test", crmDesk: "sri_lanka",
    crmTargets: { joiningDate: "2026-12-01", sales: { metric: "ftd", monthlyTarget: 25 } } };
  const coordinator = { _id: id(11), fullName: "Coordinator", email: "coordinator@example.test", permissions: ["crm", "crm_sales_team"] };
  process.env.BDFX_CRM_TARGET_POLICIES = JSON.stringify({ [coordinator._id]: { teamOnly: true } });
  t.mock.method(Staff, "find", () => query([caller, other, newCaller, waitingCaller, itManager, coordinator, sriLankaCaller]));
  t.mock.method(Broker, "find", () => query([referral]));
  t.mock.method(User, "find", () => query(clients));
  t.mock.method(Account, "find", () => query(accounts));
  t.mock.method(Order, "find", filter => {
    assert.equal(filter.status, "SUCCESS");
    assert.equal(filter.settlementAttempt, null);
    assert.equal(filter.updatedAt.$lt.toISOString(), "2026-12-08T20:00:00.000Z");
    return query(orders);
  });

  const owner = await salesTargets({ adminRole: "owner", id: id(10) }, "2026-12-08");
  assert.equal(owner.rows.length, 4);
  assert.deepEqual(owner.unresolved, []);
  assert.deepEqual(owner.rows.find(row => row.name === "New Caller").target, 9);
  assert.deepEqual(owner.rows.find(row => row.name === "Waiting Caller").target, null);
  const team = await salesTargets({ adminRole: "manager", id: coordinator._id, permissions: coordinator.permissions }, "2026-12-08");
  assert.deepEqual(team.rows, owner.rows);
  assert.equal(team.unresolved, undefined);
  const delegate = { adminRole: "manager", id: coordinator._id, permissions: ["crm_sri_lanka_reports"] };
  const sriLanka = await salesTargets(delegate, "2026-12-08", "sri_lanka");
  assert.equal(sriLanka.desk, "sri_lanka");
  assert.deepEqual(sriLanka.rows.map(row => [row.name, row.target]), [[sriLankaCaller.fullName, 25]]);
  assert.deepEqual((await salesTargets(delegate, "2026-12-08", "indonesia")).rows, []);

  const own = await salesTargets({ adminRole: "manager", id: caller._id, permissions: ["crm"] }, "2026-12-08");
  assert.deepEqual(own.rows.map(row => row.name), [caller.fullName]);
  assert.equal(own.rows[0].target, 20);
  assert.equal(own.rows[0].achieved, 23);
  assert.equal(own.rows[0].qualifyingFtds, 23);
  assert.equal(own.rows[0].depositCents, 135499);
  assert.equal(own.rows[0].short, 0);
  assert.equal(own.rows[0].extraFtds, 3);
  assert.equal(own.rows[0].incentiveCents, 1500);
  assert.equal(own.unresolved, undefined);

  const otherReport = await salesTargets({ adminRole: "manager", id: other._id }, "2026-12-08");
  assert.equal(otherReport.rows[0].achieved, 5000);
  assert.equal(otherReport.rows[0].qualifyingFtds, 1);
  assert.equal(otherReport.rows[0].depositCents, 5000);
  assert.equal(otherReport.rows[0].short, 2_495_000);
  assert.equal(otherReport.rows[0].incentiveCents, null);
  for (const permissions of [["crm", "crm_team", "crm_staff"], ["crm_sales_team"]]) {
    const scoped = await salesTargets({ adminRole: "manager", id: caller._id, permissions }, "2026-12-08");
    assert.deepEqual(scoped.rows, own.rows);
  }
  assert.deepEqual((await salesTargets({ adminRole: "manager", id: id(80) }, "2026-12-08")).rows, []);

  process.env.BDFX_CRM_TARGET_POLICIES = JSON.stringify({
    [coordinator._id]: { teamOnly: true }, [other._id]: { depositIncentiveBps: 200 },
  });
  const depositScore = async () => {
    clearSalesReports();
    const { rows } = await salesTargets({ adminRole: "manager", id: other._id, permissions: ["crm"] }, "2026-12-08");
    return rows[0];
  };
  assert.equal((await depositScore()).incentiveCents, 0);
  const repeatDeposit = { ...orders.find(row => row.accountNo === "31026"), updatedAt: new Date("2026-12-08T09:00:00Z") };
  orders.push({ ...repeatDeposit, creditedAmount: 24_950 });
  assert.equal((await depositScore()).incentiveCents, 0);
  orders.push({ ...repeatDeposit, updatedAt: new Date("2026-12-08T09:30:00Z"), creditedAmount: 5_000 });
  const aboveTarget = await depositScore();
  assert.equal(aboveTarget.depositCents, 3_000_000);
  assert.equal(aboveTarget.qualifyingFtds, 1);
  assert.equal(aboveTarget.extraDepositCents, 500_000);
  assert.equal(aboveTarget.depositIncentiveBps, 200);
  assert.equal(aboveTarget.incentiveCents, 10_000);
  orders.push({ ...repeatDeposit, updatedAt: new Date("2026-12-08T09:45:00Z"), creditedAmount: undefined });
  assert.equal((await depositScore()).incentiveCents, null);
});

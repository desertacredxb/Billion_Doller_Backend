const test = require("node:test");
const assert = require("node:assert/strict");
const { credit, monthlyTotals } = require("../services/crmCallPay.service");
const { summarize } = require("../services/crmAttendance.service");
const { validate } = require("../services/crmDistribution.service");

test("team reporting includes unmapped callers and separates attempts, answered calls and unique pickups", async t => {
  const { followUpReport, staffFilter, unassignedFilter } = require("../services/crm.service");
  const Staff = require("../models/AdminAccount");
  const Call = require("../models/CrmCall");
  const Lead = require("../models/CrmLead");
  const staff = [{ _id: "a", fullName: "Caller A", crmHashmiAgentId: "12" }, { _id: "b", fullName: "Caller B" }];
  t.mock.method(Staff, "find", filter => {
    assert.deepEqual(filter, staffFilter);
    return { select: () => ({ sort: () => ({ lean: async () => staff }) }) };
  });
  t.mock.method(Lead, "aggregate", async pipeline => {
    const facet = pipeline[0].$facet;
    if (facet) {
      assert.deepEqual(facet.stock[0].$match, unassignedFilter);
      assert.deepEqual(facet.remarks[0].$group, { _id: { $ifNull: ["$lastOutcome", ""] }, count: { $sum: 1 } });
      assert.deepEqual(facet.registrations[0].$match, { registeredAt: { $type: "date" } });
      return [{
        stock: [{ available: 70, reserved: 30 }], registrations: [{ count: 5 }],
        remarks: [{ _id: "", count: 75 }, { _id: "qualified", count: 12 }, { _id: "no_answer", count: 10 }, { _id: "account_registered", count: 3 }],
      }];
    }
    return [];
  });
  t.mock.method(Call, "aggregate", async pipeline => {
    if (!pipeline[0].$match.connected) return [{ _id: "a", verified: 9, kinds: ["hashmi"] }];
    const range = { $gte: new Date("2026-11-29T20:00:00Z"), $lt: new Date("2026-11-30T20:00:00Z") };
    assert.deepEqual(pipeline[0].$match.$or, [{ customerAnsweredAt: range }, { customerAnsweredAt: null, occurredAt: range }]);
    return [{ _id: { agent: "a", day: "2026-11-30" }, unique: 2, repeats: 3, unresolved: 1 }];
  });
  const { agents, dataBank } = await followUpReport(new Date("2026-11-30T10:00:00Z"));
  const { remarks, ...stock } = dataBank;
  assert.deepEqual(stock, { total: 100, available: 70, autoAvailable: 40, withoutRemark: 75, websiteRegistrations: 5 });
  assert.equal(remarks.qualified, 12);
  assert.equal(remarks.no_answer, 10);
  assert.equal(remarks.account_registered, 3);
  assert.equal(remarks.switched_off, 0);
  assert.equal(Object.values(remarks).reduce((sum, count) => sum + count, stock.withoutRemark), stock.total);
  assert.ok(agents.every(agent => agent.dialer === "9ance"));
  assert.deepEqual(agents.map(a => [a.name, a.verified, a.connected, a.uniqueConnected, a.dialerMapped, a.providerReported]), [
    ["Caller A", 9, 6, 2, false, false], ["Caller B", 0, 0, 0, false, false],
  ]);
});

test("daily credit is capped before summing across rates and currencies", () => {
  assert.equal(credit(45, { dailyMinor: 10000 }).payMinor, 5000);
  assert.equal(credit(150, { dailyMinor: 10000 }).payMinor, 10000);
  assert.equal(credit(1, null).payMinor, null);
  const days = [120, 0, 45, 90].map((unique, i) => ({ _id: { agent: "a", day: "2026-05-0" + (i + 1) }, unique, unresolved: 0, repeats: 2 }));
  const rates = [{ agent: "a", effectiveFrom: "2026-05-04", dailyMinor: 20000, currency: "AED" },
    { agent: "a", effectiveFrom: "2026-05-02", dailyMinor: 10000, currency: "INR" }];
  const result = monthlyTotals(days, rates).get("a");
  assert.equal(result.missingRates, 1); assert.equal(result.units, 225);
  assert.deepEqual(result.amounts, { INR: 5000, AED: 20000 });
});

test("midnight and overlapping sessions count only the actual worked time", () => {
  const start = new Date("2026-05-01T20:00:00Z"), end = new Date(+start + 86400000);
  const shifts = [{ agent: "a", start: new Date(+start - 3600000), end: new Date(+start + 1800000) },
    { agent: "a", start: new Date(+start + 900000), end: new Date(+start + 3600000) }];
  const live = summarize(shifts, start, end, new Date(+start + 2700000)).get("a");
  assert.equal(live.onDuty, true); assert.equal(live.seconds, 2700); assert.equal(live.lastOut, null);
  const ended = summarize(shifts, start, end, end).get("a");
  assert.equal(ended.onDuty, false); assert.equal(ended.seconds, 3600); assert.deepEqual(ended.lastOut, shifts[1].end);
});

test("distribution rejects duplicate seats and invalid totals before reserving stock", () => {
  const body = { requestId: "00000000-1111-2222-3333-444444444444", source: "Fixture", agents: ["000000000000000000000001"], quantity: 3 };
  assert.deepEqual(validate(body), body.agents);
  assert.throws(() => validate({ ...body, agents: body.agents.concat(body.agents) }), { status: 400 });
  assert.throws(() => validate({ ...body, quantity: -1 }), { status: 400 });
});

test("staff stock, pending calls and remark lists use the signed-in caller's assignment", async t => {
  const { overview, listLeads } = require("../services/crm.service");
  const Staff = require("../models/AdminAccount");
  const Lead = require("../models/CrmLead");
  const Call = require("../models/CrmCall");
  const attendance = require("../services/crmAttendance.service");
  const first = "000000000000000000000001";
  const second = "000000000000000000000002";
  const observers = [{ id: first, count: 3 }, { id: second, count: 1 }];
  const query = { where() { return this; }, equals() { return this; }, select() { return this; }, sort() { return this; },
    skip() { return this; }, limit() { return this; }, lean: async () => [] };
  t.mock.method(Staff, "find", () => query);
  t.mock.method(Call, "aggregate", async () => []);
  t.mock.method(attendance, "report", async () => new Map());
  let signedIn, pendingFilter, expectedFilter;
  t.mock.method(Lead, "aggregate", async pipeline => {
    const facet = pipeline.at(-1).$facet;
    if (!facet) return [];
    assert.deepEqual(Object.keys(pipeline[0].$match), ["assignedTo"]);
    assert.equal(String(pipeline[0].$match.assignedTo), signedIn.id);
    assert.equal(facet.stock, undefined);
    pendingFilter = facet.pendingCalls[0].$match;
    assert.deepEqual(pendingFilter, { status: "new", accountOpened: { $ne: true }, assignedTo: { $ne: null }, lastOutcome: { $in: [null, ""] }, followUpAt: null });
    assert.deepEqual(facet.awaitingRemark[0].$match, { status: "worked", lastOutcome: { $in: [null, ""] } });
    return [{ remarks: [{ _id: "", count: signedIn.count }, { _id: "language_barrier", count: 1 }],
      pendingCalls: [{ count: 1 }], awaitingRemark: [], registrations: [] }];
  });
  function checkList(filter) {
    assert.equal(String(filter.$and[0].assignedTo), signedIn.id);
    if (expectedFilter) assert.deepEqual(filter.$and.at(-1), expectedFilter);
  }
  t.mock.method(Lead, "find", filter => { checkList(filter); return query; });
  t.mock.method(Lead, "countDocuments", async filter => { checkList(filter); return 0; });
  for (signedIn of observers) {
    const principal = { id: signedIn.id, adminRole: "manager", permissions: ["crm", "crm_team", "crm_view"] };
    const report = await overview(principal, "2026-12-01");
    assert.equal(report.dataBank, null);
    assert.equal(report.bank, null);
    assert.equal(report.pending, null);
    assert.equal(report.myDataBank.total, signedIn.count + 1);
    assert.equal(report.myDataBank.withRemark, 1);
    assert.equal(report.myDataBank.awaitingRemark, 0);
    assert.equal(report.myDataBank.remarks.language_barrier, 1);
    assert.equal(report.myDataBank.pendingToCall, 1);
    assert.equal(report.myDataBank.withoutRemark, signedIn.count);
    assert.equal(Object.hasOwn(report.myDataBank, "available"), false);
    for (const [view, filter] of [["leads", null], ["pending_to_call", pendingFilter], ["outcome_no_answer", { lastOutcome: "no_answer" }],
      ["awaiting_outcome", { status: "worked", lastOutcome: { $in: [null, ""] } }],
      ["with_remark", { lastOutcome: { $type: "string", $ne: "" } }],
      ...["language_barrier", "no_incoming_calls", "invalid_number"].map(outcome => ["outcome_" + outcome, { lastOutcome: outcome }]),
      ["without_remark", { lastOutcome: { $in: [null, ""] } }], ["registrations", { registeredAt: { $type: "date" } }]]) {
      expectedFilter = filter;
      await listLeads(principal, { view, scope: "team", agent: signedIn.id === first ? second : first });
    }
  }
});

test("team data bank grant opens all lead stocks, filtered records and history while keeping the personal calling identity", async t => {
  const { overview, listLeads, history } = require("../services/crm.service");
  const Staff = require("../models/AdminAccount");
  const Lead = require("../models/CrmLead");
  const Call = require("../models/CrmCall");
  const attendance = require("../services/crmAttendance.service");
  const me = "000000000000000000000001", other = "000000000000000000000002";
  const manager = { id: me, adminRole: "manager", permissions: ["crm", "crm_data_bank", "crm_lead_data"] };
  const staff = [{ _id: me, fullName: "Agent A", crmIndiaVoiceSipUser: "own-line" },
    { _id: other, fullName: "Agent B", crmIndiaVoiceSipUser: "another-line" }];
  function query(rows) {
    return { where() { return this; }, equals(id) { rows = rows.filter(row => row._id === id); return this; },
      sort() { return this; }, select() { return this; }, skip() { return this; }, limit() { return this; }, lean: async () => rows };
  }
  t.mock.method(Staff, "find", () => query(staff));
  t.mock.method(Call, "aggregate", async () => []);
  t.mock.method(attendance, "report", async () => new Map());
  t.mock.method(Lead, "aggregate", async pipeline => {
    if (!pipeline[0].$facet) return [];
    return [{ stock: [{ available: 8, reserved: 2 }], remarks: [{ _id: "no_answer", count: 12 }], registrations: [] }];
  });
  t.mock.method(Lead, "countDocuments", async () => 0);
  const bank = await overview(manager, "2026-12-01", "team");
  assert.equal(bank.dataBank.total, 12);
  assert.equal(bank.dataBank.autoAvailable, 6);
  assert.equal(bank.myDataBank, null);
  assert.deepEqual(bank.dataBankAgents, staff.map(a => ({ id: a._id, name: a.fullName })));
  assert.deepEqual(bank.agents.map(a => [a.id, a.indiaVoiceSipUser]), [[me, "own-line"]]);
  let filter;
  t.mock.method(Lead, "find", f => { filter = f; return query([]); });
  await listLeads(manager, { scope: "team", view: "unassigned" });
  assert.deepEqual(filter.$and[0], {});
  assert.equal(filter.$and.at(-1).assignedTo, null);
  await listLeads(manager, { scope: "team", agent: other, view: "outcome_no_answer" });
  assert.equal(String(filter.$and[0].assignedTo), other);
  assert.deepEqual(filter.$and.at(-1), { lastOutcome: "no_answer" });
  await listLeads(manager, { agent: other });
  assert.equal(String(filter.$and[0].assignedTo), me);
  t.mock.method(Lead, "findOne", f => { filter = f; return query({ _id: other }); });
  t.mock.method(Call, "find", () => query([]));
  await history(manager, other, "team");
  assert.equal(filter.assignedTo, undefined);
  await history({ ...manager, permissions: ["crm", "crm_lead_data"] }, other, "team");
  assert.equal(String(filter.assignedTo), me);
});

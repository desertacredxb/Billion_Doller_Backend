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
  t.mock.method(Lead, "countDocuments", filter => {
    assert.deepEqual(filter, {});
    return { hint: async index => { assert.equal(index, "_id_"); return 100; } };
  });
  t.mock.method(Lead, "aggregate", async pipeline => {
    if (pipeline[0].$match === unassignedFilter) return [{ available: 70, reserved: 30 }];
    return [];
  });
  t.mock.method(Call, "aggregate", async pipeline => {
    if (!pipeline[0].$match.connected) return [{ _id: "a", verified: 9, kinds: ["hashmi"] }];
    const range = { $gte: new Date("2026-11-29T20:00:00Z"), $lt: new Date("2026-11-30T20:00:00Z") };
    assert.deepEqual(pipeline[0].$match.$or, [{ customerAnsweredAt: range }, { customerAnsweredAt: null, occurredAt: range }]);
    return [{ _id: { agent: "a", day: "2026-11-30" }, unique: 2, repeats: 3, unresolved: 1 }];
  });
  const { agents, dataBank } = await followUpReport(new Date("2026-11-30T10:00:00Z"));
  assert.deepEqual(dataBank, { total: 100, available: 70, autoAvailable: 40 });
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

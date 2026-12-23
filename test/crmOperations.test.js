const test = require("node:test");
const assert = require("node:assert/strict");
const { credit, monthlyTotals } = require("../services/crmCallPay.service");
const { summarize } = require("../services/crmAttendance.service");
const { assign, distributionStaff, limits, validate } = require("../services/crmDistribution.service");
const { mainDesk } = require("../services/crmDeskScope");
const { invalidateLeadSnapshots } = require("../services/crmLeadSnapshots");

test("team reporting includes unmapped callers and separates attempts, answered calls and unique pickups", async t => {
  t.after(() => invalidateLeadSnapshots(null));
  const { followUpReport, staffFilter, unassignedFilter } = require("../services/crm.service");
  const Staff = require("../models/AdminAccount");
  const Call = require("../models/CrmCall");
  const Lead = require("../models/CrmLead");
  const staff = [{ _id: "a", fullName: "Caller A", crmHashmiAgentId: "12" }, { _id: "b", fullName: "Caller B" }];
  t.mock.method(Staff, "find", filter => {
    assert.deepEqual(filter, { ...staffFilter, ...mainDesk });
    return { select: () => ({ sort: () => ({ lean: async () => staff }) }) };
  });
  t.mock.method(Lead, "aggregate", async pipeline => {
    const facet = pipeline.at(-1).$facet;
    if (facet) {
      assert.deepEqual(pipeline[0].$match, mainDesk);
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
    return [{ _id: { agent: "a", day: "2026-11-30" }, unique: 2, targetUnique: 1, repeats: 3, unresolved: 1 }];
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
    ["Caller A", 9, 6, 1, false, false], ["Caller B", 0, 0, 0, false, false],
  ]);
});

test("bulk lead source totals share bounded queries and refresh after a committed stock change", async t => {
  const { sources } = require("../services/crmDistribution.service");
  const Lead = require("../models/CrmLead");
  t.after(() => {
    invalidateLeadSnapshots(null);
    invalidateLeadSnapshots("sri_lanka");
  });
  let finishIndia;
  let reads = 0;
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const firstStock = [{ _id: "Fixture", count: 20 }];
  const latestStock = [{ _id: "Fixture", count: 5 }];
  const sriLankaStock = [{ _id: "Sri Lanka fixture", count: 9 }];
  t.mock.method(Lead, "aggregate", (pipeline, options) => {
    reads++;
    assert.equal(options.timeoutMS, 20_000);
    if (pipeline[0].$match.crmDesk === "sri_lanka") return Promise.resolve(sriLankaStock);
    assert.deepEqual(pipeline[0].$match.crmDesk, mainDesk.crmDesk);
    if (reads === 1) return new Promise(resolve => { finishIndia = resolve; });
    return Promise.resolve(latestStock);
  });

  const first = sources(null), duplicate = sources(null);
  await Promise.resolve();
  assert.equal(reads, 1);
  assert.deepEqual(await sources("sri_lanka"), sriLankaStock);
  invalidateLeadSnapshots(null);
  const refreshed = sources(null);
  await Promise.resolve();
  assert.equal(reads, 2);
  finishIndia(firstStock);
  assert.deepEqual(await Promise.all([first, duplicate, refreshed]), [firstStock, firstStock, latestStock]);
  assert.deepEqual(await sources(null), latestStock);
  assert.deepEqual(await sources("sri_lanka"), sriLankaStock);
  assert.equal(reads, 3);
  now = 30_000;
  assert.deepEqual(await sources(null), latestStock);
  assert.equal(reads, 4);
});

test("a single call must meet the talk-time minimum before its customer can earn target credit", async t => {
  const Call = require("../models/CrmCall");
  const { confirmedCounts } = require("../services/crmConnected.service");
  const start = new Date("2026-12-12T20:00:00Z"), end = new Date("2026-12-13T20:00:00Z");
  t.mock.method(Call, "aggregate", async pipeline => {
    const [{ $match }, , , { $project }, { $group: byPhone }, , { $group: byDay }] = pipeline;
    assert.equal($match.connected, true);
    assert.equal(Object.hasOwn($match, "talkSeconds"), false);
    assert.deepEqual($project.meetsTalkMinimum, {
      $and: [{ $isNumber: "$talkSeconds" }, { $gte: ["$talkSeconds", 40] }],
    });
    assert.deepEqual(byPhone._id, { agent: "$agent", day: "$day", phone: "$phone" });
    assert.deepEqual(byPhone.calls, { $sum: 1 });
    assert.deepEqual(byPhone.meetsTalkMinimum, { $max: "$meetsTalkMinimum" });
    assert.deepEqual(byDay.targetUnique, { $sum: { $cond: [{ $and: ["$known", "$meetsTalkMinimum"] }, 1, 0] } });
    assert.deepEqual(byDay.unique, { $sum: { $cond: ["$known", 1, 0] } });
    return [];
  });
  await confirmedCounts(start, end);
});

test("daily credit is capped before summing across rates and currencies", () => {
  assert.equal(credit(45, { dailyMinor: 10000 }).payMinor, 5000);
  assert.equal(credit(150, { dailyMinor: 10000 }).payMinor, 10000);
  assert.equal(credit(1, null).payMinor, null);
  const days = [120, 0, 45, 90].map((unique, i) => ({ _id: { agent: "a", day: "2026-05-0" + (i + 1) }, unique, targetUnique: 0, unresolved: 0, repeats: 2 }));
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
  assert.throws(() => validate({ ...body, quantity: limits.perAgent + 1 }), { status: 400 });
});

test("bulk assignment lists active agents before dialer setup, splits 9,000 leads evenly and supports retries", async t => {
  const mongoose = require("mongoose");
  const Staff = require("../models/AdminAccount");
  const Lead = require("../models/CrmLead");
  const Distribution = require("../models/CrmDistribution");
  const id = value => value.toString(16).padStart(24, "0");
  const agents = Array.from({ length: 9 }, (_, index) => id(index + 1));
  const stock = Array.from({ length: 9000 }, (_, index) => ({ _id: id(index + 100) }));
  const session = {};
  const input = { requestId: "00000000-1111-2222-3333-444444444444", source: "Fixture", agents, quantity: 9000 };
  const manager = { id: id(10) };
  let recorded;
  let writeCount = 0;
  const query = value => ({
    select() { return this; }, sort() { return this; },
    limit(count) { assert.equal(count, input.quantity); return this; },
    session(value) { assert.equal(value, session); return this; },
    lean() { return this; }, then(resolve) { return Promise.resolve(value).then(resolve); },
  });
  t.mock.method(mongoose.connection, "transaction", run => run(session));
  const { staffFilter } = require("../services/crm.service");
  t.mock.method(Staff, "find", filter => {
    assert.deepEqual(filter, { ...staffFilter, ...mainDesk });
    return query(agents.map(_id => ({ _id })));
  });
  t.mock.method(Distribution, "findById", key => { assert.equal(key, input.requestId); return query(recorded); });
  t.mock.method(Lead, "find", filter => {
    assert.equal(filter.source, input.source);
    assert.equal(filter.assignedTo, null);
    return query(stock);
  });
  t.mock.method(Lead, "bulkWrite", async (updates, options) => {
    writeCount++;
    assert.equal(options.session, session);
    assert.equal(updates.length, agents.length);
    for (const [index, { updateMany }] of updates.entries()) {
      assert.equal(String(updateMany.update.$set.assignedTo), agents[index]);
      assert.equal(updateMany.filter.assignedTo, null);
      assert.equal(updateMany.filter.source, input.source);
      assert.deepEqual(updateMany.filter._id.$in, stock.filter((_, i) => i % agents.length === index).map(lead => lead._id));
    }
    return { modifiedCount: stock.length };
  });
  t.mock.method(Distribution, "create", async ([record], options) => {
    assert.equal(options.session, session);
    recorded = record;
  });
  assert.throws(() => validate({ ...input, quantity: 9001 }), { status: 400 });
  assert.deepEqual((await distributionStaff()).map(agent => agent._id), agents);
  const expected = { assigned: 9000, counts: Array(9).fill(1000) };
  assert.deepEqual(await assign(manager, input), expected);
  assert.deepEqual(await assign(manager, input), expected);
  assert.equal(writeCount, 1);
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
    assert.deepEqual(pipeline[0].$match.crmDesk, mainDesk.crmDesk);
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
  t.after(() => invalidateLeadSnapshots(null));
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
  t.mock.method(Staff, "find", filter => query(filter._id ? staff.filter(row => row._id === filter._id) : staff));
  t.mock.method(Call, "aggregate", async () => []);
  t.mock.method(attendance, "report", async () => new Map());
  t.mock.method(Lead, "aggregate", async pipeline => {
    if (!pipeline.at(-1).$facet) return [];
    return [{ stock: [{ available: 8, reserved: 2 }], remarks: [{ _id: "no_answer", count: 12 }], registrations: [] }];
  });
  t.mock.method(Lead, "countDocuments", async () => 0);
  const bank = await overview(manager, "2026-12-01", "team");
  assert.equal(bank.teamReportAgents, undefined);
  assert.equal(bank.dataBank.total, 12);
  assert.equal(bank.dataBank.autoAvailable, 6);
  assert.equal(bank.myDataBank, null);
  assert.deepEqual(bank.dataBankAgents, staff.map(a => ({ id: a._id, name: a.fullName })));
  assert.deepEqual(bank.agents.map(a => [a.id, a.indiaVoiceSipUser]), [[me, "own-line"]]);
  let filter;
  t.mock.method(Lead, "find", f => { filter = f; return query([]); });
  await listLeads(manager, { scope: "team", view: "unassigned" });
  assert.deepEqual(filter.$and[0], mainDesk);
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

test("a calling team leader receives member metrics and keeps only their own headset and workspace", async t => {
  const { overview } = require("../services/crm.service");
  const Staff = require("../models/AdminAccount");
  const Lead = require("../models/CrmLead");
  const Call = require("../models/CrmCall");
  const attendance = require("../services/crmAttendance.service");
  const member = "000000000000000000000001", leader = "000000000000000000000002";
  const staff = [{ _id: member, fullName: "Member", crmIndiaVoiceSipUser: "member-line" },
    { _id: leader, fullName: "Leader", crmIndiaVoiceSipUser: "leader-line" }];
  t.mock.method(Staff, "find", () => ({
    select() { return this; }, sort() { return this; }, lean: async () => staff,
  }));
  t.mock.method(attendance, "report", async () => new Map());
  t.mock.method(Lead, "aggregate", async pipeline => {
    if (!pipeline.at(-1).$facet) return [];
    return [{ stock: [], remarks: [], registrations: [], pendingCalls: [], awaitingRemark: [] }];
  });
  t.mock.method(Lead, "countDocuments", async () => 0);
  t.mock.method(Call, "aggregate", async pipeline => {
    assert.deepEqual(pipeline[0].$match.agent.$in, [member, leader]);
    return pipeline[0].$match.connected ? [{ _id: { agent: member }, unique: 3, targetUnique: 2, repeats: 2, unresolved: 0 }] : [];
  });
  const principal = { id: leader, adminRole: "manager", permissions: ["crm", "crm_team", "crm_data_bank", "crm_view"] };
  for (const scope of [undefined, "team"]) {
    const report = await overview(principal, "2026-12-07", scope);
    assert.deepEqual(report.teamReportAgents.map(a => [a.id, a.name, a.connected, a.uniqueConnected]), [
      [member, "Member", 5, 2], [leader, "Leader", 0, 0],
    ]);
    for (const a of report.teamReportAgents) assert.ok(Object.keys(a).every(key => !key.startsWith("indiaVoice")));
    assert.deepEqual(report.agents.map(a => [a.id, a.indiaVoiceSipUser, a.connected]), [[leader, "leader-line", 0]]);
    assert.ok(scope ? report.dataBank : report.myDataBank);
    assert.equal(scope ? report.myDataBank : report.dataBank, null);
  }
  const oldPolicies = process.env.BDFX_CRM_TARGET_POLICIES;
  t.after(() => {
    if (oldPolicies === undefined) delete process.env.BDFX_CRM_TARGET_POLICIES;
    else process.env.BDFX_CRM_TARGET_POLICIES = oldPolicies;
  });
  process.env.BDFX_CRM_TARGET_POLICIES = JSON.stringify({ [leader]: { teamOnly: true } });
  const report = await overview(principal, "2026-12-07");
  assert.equal(report.teamTargetsOnly, true);
  assert.deepEqual(report.teamReportAgents.map(a => a.callTarget), [90, null]);
  assert.deepEqual(report.agents.map(a => a.id), [leader]);
});

test("live desk calling cards apply HR targets for the owner and Sri Lanka report viewer", async t => {
  const { overview } = require("../services/crm.service");
  const { callingCycle, readSchedule } = require("../services/crmCallingSchedule.service");
  const Staff = require("../models/AdminAccount");
  const Lead = require("../models/CrmLead");
  const Call = require("../models/CrmCall");
  const attendance = require("../services/crmAttendance.service");
  const date = "2026-12-12";
  const staff = [
    { _id: "000000000000000000000021", fullName: "Caller on leave", crmDesk: "sri_lanka" },
    { _id: "000000000000000000000022", fullName: "Half-day caller", crmDesk: "sri_lanka", crmTargets: { dailyCalls: 100 } },
  ];
  const oldToken = process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN;
  process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN = "fixture";
  t.after(() => {
    if (oldToken === undefined) delete process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN;
    else process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN = oldToken;
  });
  const window = callingCycle(date, true);
  t.mock.method(global, "fetch", async () => ({ ok: true, json: async () => ({ ...window,
    employees: staff.map((agent, index) => ({ crmId: agent._id, scheduledDays: 25, scheduledToDate: 9, workdays: { [date]: index * 0.5 } })),
  }) }));
  t.mock.method(Staff, "find", filter => {
    assert.equal(filter.crmDesk, "sri_lanka");
    return { select() { return this; }, sort() { return this; }, lean: async () => staff };
  });
  let bankReads = 0;
  t.mock.method(Lead, "aggregate", async pipeline => {
    if (!pipeline.at(-1).$facet) return [];
    bankReads++;
    return [{ stock: [], remarks: [], registrations: [] }];
  });
  t.mock.method(Lead, "countDocuments", async () => 0);
  t.mock.method(Call, "aggregate", async stages => {
    const match = stages[0].$match;
    if (match.connected) {
      assert.deepEqual(match.kind.$in, ["voiger"]);
      return [{ _id: { agent: staff[1]._id }, unique: 2, targetUnique: 1, repeats: 1, unresolved: 0 }];
    }
    assert.deepEqual(match.kind.$in, ["outcome", "voiger"]);
    return [{ _id: staff[1]._id, verified: 4, kinds: ["voiger"], logged: 0, talkSeconds: 39, missingTalkTime: 1 }];
  });
  t.mock.method(attendance, "report", async () => new Map());
  await readSchedule(window);
  const report = await overview({ adminRole: "owner", permissions: [] }, date, undefined, "sri_lanka");
  assert.deepEqual(report.agents.map(agent => agent.callTarget), [0, 50]);
  assert.equal(report.agents[1].uniqueConnected, 1);
  assert.equal(report.agents[1].connected, 3);
  assert.equal(report.agents[1].talkSeconds, 39);
  assert.equal(report.agents[1].talkTimeAvailable, false);
  const delegated = await overview({ adminRole: "manager", id: "000000000000000000000023",
    permissions: ["crm", "crm_data_bank", "crm_sri_lanka_reports"] }, date, "team", "sri_lanka");
  assert.equal(delegated.desk, "sri_lanka");
  assert.deepEqual(delegated.agents, report.agents);
  assert.equal(delegated.dataBank, null);
  assert.equal(delegated.myDataBank, null);
  assert.equal(bankReads, 1);
});

test("calling period totals cross Dubai month boundaries and an agent sees their own counts", async t => {
  const { callingPeriod } = require("../services/crmCallingPeriod.service");
  const { permissionForRequest } = require("../services/adminPolicy");
  const Call = require("../models/CrmCall");
  const Staff = require("../models/AdminAccount");
  const me = "000000000000000000000001", colleague = "000000000000000000000002";
  const date = new Date("2026-12-07T13:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: date.getTime() });
  let team;
  const oldRoster = process.env.BDFX_CALLING_REPORT_ROSTER;
  const previous = "000000000000000000000003";
  process.env.BDFX_CALLING_REPORT_ROSTER = JSON.stringify({ aliases: [["old@example.test", "current@example.test"]],
    excludeNames: ["Noncaller"], excludeEmails: ["ops@example.test"] });
  t.after(() => {
    if (oldRoster === undefined) delete process.env.BDFX_CALLING_REPORT_ROSTER;
    else process.env.BDFX_CALLING_REPORT_ROSTER = oldRoster;
  });
  const oldToken = process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN;
  process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN = "fixture";
  t.after(() => {
    if (oldToken === undefined) delete process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN;
    else process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN = oldToken;
  });
  t.mock.method(global, "fetch", async url => {
    const from = url.searchParams.get("from");
    assert.equal(url.searchParams.get("until"), from === "2026-12-01" ? "2026-12-31" : "2026-12-20");
    return { ok: true, json: async () => ({
      from, through: "2026-12-07", until: url.searchParams.get("until"),
      employees: [{ crmId: me, emails: [], scheduledDays: 23.5, scheduledToDate: 15, workdays: { "2026-12-07": 0.5 } }],
    }) };
  });
  t.mock.method(Call, "aggregate", async pipeline => {
    const { $match } = pipeline[0];
    const range = $match.$or[0].customerAnsweredAt;
    assert.deepEqual(pipeline.find(stage => stage.$project).$project.agent.$switch.branches,
      [{ case: { $eq: ["$agent", previous] }, then: me }]);
    assert.ok(["2026-11-20T20:00:00.000Z", "2026-11-30T20:00:00.000Z"].includes(range.$gte.toISOString()));
    assert.equal(range.$lt.toISOString(), "2026-12-07T20:00:00.000Z");
    assert.equal($match.agent, undefined);
    const groups = [
      { _id: { agent: me, day: "2026-11-21" }, unique: 7, targetUnique: 5, repeats: 2, unresolved: 1 },
      { _id: { agent: me, day: "2026-12-07" }, unique: 4, targetUnique: 3, repeats: 1, unresolved: 0 },
    ];
    groups.push({ _id: { agent: colleague, day: "2026-12-07" }, unique: 2, targetUnique: 1, repeats: 1, unresolved: 0 });
    return groups.filter(row => new Date(row._id.day + "T00:00:00+04:00") >= range.$gte);
  });
  t.mock.method(Staff, "find", filter => {
    if (filter.email?.$in) return { select() { return this; }, lean: async () =>
      [{ _id: previous, email: "old@example.test" }, { _id: me, email: "current@example.test" }] };
    assert.ok(filter.$or);
    assert.equal(filter.$or[0]["crmCallingMemberships.desk"], "india");
    assert.deepEqual(filter.email.$nin, require("../services/adminPolicy").ownerEmails());
    const roster = [{ _id: me, fullName: "Me", permissions: ["crm"], createdAt: new Date("2026-11-01T00:00:00Z") }, { _id: previous, fullName: "Old" },
      { _id: "4", fullName: "Noncaller" }, { _id: "5", email: "ops@example.test" }];
    roster.push({ _id: colleague, fullName: "Former caller" });
    return { select() { return this; }, sort() { return this; }, lean: async () => roster };
  });
  assert.equal(permissionForRequest({ originalUrl: "/api/crm/calling-period", method: "GET" }), "crm_team");
  for (const permissions of [["crm", "crm_data_bank"], ["crm", "crm_team"]]) {
    team = permissions.includes("crm_team");
    const principal = { adminRole: "manager", id: me, permissions };
    const { rows, teamTotals } = await callingPeriod(principal, "2026-11-21", "2026-12-07");
    assert.equal(rows.length, team ? 2 : 1);
    assert.deepEqual(teamTotals, { connected: 18, unique: 9, monthlyTarget: 2115, pending: 2107,
      shortToDate: 1342, targetToDate: 1350, dayConnected: 8, dayUnique: 4, dayTarget: 45, dayShort: 42, scheduled: 1, accounts: 2 });
    assert.deepEqual(rows[0], { id: me, name: "Me", unique: 8, connected: 15, monthlyTarget: 2115, pending: 2107, shortToDate: 1342,
      targetToDate: 1350, dayConnected: 5, dayUnique: 3, dayTarget: 45, dayShort: 42 });
    if (team) { assert.equal(rows[1].connected, 3); assert.equal(rows[1].pending, null); }
    await assert.rejects(callingPeriod(principal, "2026-12-07", "2026-12-01"), { status: 400 });
  }
  const calendar = await callingPeriod({ adminRole: "manager", id: me, permissions: ["crm"] }, undefined, "2026-12-07", "calendar");
  assert.equal(calendar.from, "2026-12-01");
  assert.equal(calendar.until, "2026-12-31");
  assert.equal(calendar.rows[0].unique, 3);
  assert.equal(calendar.rows[0].pending, 2112);
});

test("all three calling reports follow Dubai membership dates and retain completed calls", async t => {
  const { callingPeriod } = require("../services/crmCallingPeriod.service");
  const { callingMembershipChange } = require("../services/crmTargetRoster");
  const Staff = require("../models/AdminAccount");
  const Call = require("../models/CrmCall");
  const through = "2026-12-11";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(through + "T09:00:00Z") });
  const owner = { adminRole: "owner", id: "000000000000000000000010", permissions: [] };
  const departed = { _id: "000000000000000000000011", fullName: "Former India caller", permissions: ["crm"], enabled: false,
    createdAt: new Date("2026-12-01T00:00:00Z"), disabledAt: new Date("2026-12-10T00:00:00Z"), archivedAt: new Date("2026-12-11T00:00:00Z") };
  const added = { _id: "000000000000000000000012", fullName: "New India caller", permissions: ["crm"], enabled: true,
    createdAt: new Date("2026-12-11T00:00:00Z"), crmTargets: { dailyCalls: 75 } };
  const sriLanka = { _id: "000000000000000000000013", fullName: "Transferred caller", permissions: ["crm"], enabled: true,
    createdAt: new Date("2026-12-05T00:00:00Z"), crmDesk: "sri_lanka" };
  const indonesia = { ...sriLanka, crmDesk: "indonesia" };
  indonesia.crmCallingMemberships = callingMembershipChange(sriLanka, indonesia, through);
  const oldToken = process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN;
  process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN = "fixture";
  t.after(() => {
    if (oldToken === undefined) delete process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN;
    else process.env.BDFX_N8N_BUSINESS_REPORT_TOKEN = oldToken;
  });
  const departedDays = Object.fromEntries(Array.from({ length: 9 }, (_, index) => ["2026-12-0" + (index + 1), 1]));
  departedDays["2026-12-08"] = 0;
  departedDays["2026-12-09"] = 0.5;
  t.mock.method(global, "fetch", async () => ({ ok: true, json: async () => ({ from: "2026-12-01", through, until: "2026-12-31",
    employees: [{ crmId: departed._id, scheduledDays: 29.5, scheduledToDate: 9.5, workdays: departedDays }],
  }) }));
  t.mock.method(Call, "aggregate", async stages => stages[0].$match.kind.$in.includes("voiger") ?
    [{ _id: { agent: sriLanka._id, day: "2026-12-10" }, unique: 2, targetUnique: 1, repeats: 1, unresolved: 0 }] :
    [{ _id: { agent: departed._id, day: "2026-12-09" }, unique: 4, targetUnique: 3, repeats: 1, unresolved: 0 }]);
  t.mock.method(Call, "exists", async filter => { assert.equal(filter.kind, "voiger"); return { _id: "voiger-fixture" }; });
  t.mock.method(Staff, "find", filter => ({ select() { return this; }, sort() { return this; },
    lean: async () => filter.email?.$in ? [] : filter.$or[0]["crmCallingMemberships.desk"] === "india" ? [departed, added] : [indonesia],
  }));
  const [india, sri, indo] = await Promise.all([
    callingPeriod(owner, undefined, through, "calendar"),
    callingPeriod(owner, undefined, through, "calendar", "sri_lanka"),
    callingPeriod(owner, undefined, through, "calendar", "indonesia"),
  ]);
  assert.equal(india.rows[0].unique, 3);
  assert.equal(india.rows[0].connected, 5);
  assert.equal(india.rows[0].monthlyTarget, 675);
  assert.equal(india.rows[0].dayTarget, 0);
  assert.equal(india.teamTotals.monthlyTarget, 2250);
  assert.equal(india.teamTotals.dayTarget, 75);
  assert.equal(india.teamTotals.provisional, true);
  assert.equal(sri.teamTotals.monthlyTarget, 540);
  assert.equal(sri.teamTotals.dayTarget, 0);
  assert.equal(sri.callRecordsAvailable, true);
  assert.equal(sri.teamTotals.unique, 1);
  assert.equal(sri.teamTotals.connected, 3);
  const sriReports = { adminRole: "manager", id: "000000000000000000000014", permissions: ["crm_sri_lanka_reports"] };
  assert.deepEqual(await callingPeriod(sriReports, undefined, through, "calendar", "sri_lanka"), sri);
  assert.equal(indo.teamTotals.monthlyTarget, 1890);
  assert.equal(indo.teamTotals.dayTarget, 90);
  assert.equal(indo.teamTotals.connected, 0);
});

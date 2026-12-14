const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Staff = require("../models/AdminAccount");
const Lead = require("../models/CrmLead");
const { dialableVoigerLead, importDeskLeads, moveToDesk, deskPhone, whatsappDeskLead } = require("../services/crmCountryDesk.service");
const { INDONESIA, SRI_LANKA, mainDesk } = require("../services/crmDeskScope");

const id = "64a18b33dd4fb15a2b01c001";
const session = { id: "desk-transaction" };
const newAssignee = "64a18b33dd4fb15a2b01c003";
const leadId = "64a18b33dd4fb15a2b01c004";
const manager = { id: "64a18b33dd4fb15a2b01c005", adminRole: "manager", permissions: ["crm_sri_lanka_assign"] };

test("Sri Lanka bulk assignment only takes unassigned desk leads and checks recipient membership in the transaction", async t => {
  const Distribution = require("../models/CrmDistribution");
  const { assign } = require("../services/crmDistribution.service");
  const input = { source: "Fixture", requestId: "00000000-1111-2222-3333-444444444444", agents: [newAssignee], quantity: 1, desk: SRI_LANKA };
  t.mock.method(mongoose.connection, "transaction", work => work(session));
  t.mock.method(Distribution, "findById", () => ({ session: () => ({ lean: async () => null }) }));
  let eligible = true;
  t.mock.method(Staff, "updateMany", async (filter, change, options) => {
    assert.equal(filter.crmDesk, SRI_LANKA);
    assert.equal(filter.enabled, true);
    assert.equal(filter.archivedAt, null);
    assert.deepEqual(filter._id.$in.map(String), [newAssignee]);
    assert.equal(options.session, session);
    return { matchedCount: eligible ? 1 : 0 };
  });
  const read = t.mock.method(Lead, "find", filter => {
    assert.equal(filter.crmDesk, SRI_LANKA);
    assert.equal(filter.assignedTo, null);
    const query = { sort: () => query, select: () => query, limit: () => query, session: () => query, lean: async () => [{ _id: leadId }] };
    return query;
  });
  t.mock.method(Lead, "bulkWrite", async ([{ updateMany }], options) => {
    assert.equal(updateMany.filter.crmDesk, SRI_LANKA);
    assert.equal(updateMany.filter.assignedTo, null);
    assert.equal(String(updateMany.update.$set.assignedTo), newAssignee);
    assert.equal(options.session, session);
    return { modifiedCount: 1 };
  });
  t.mock.method(Distribution, "create", async ([record]) => assert.equal(record.crmDesk, SRI_LANKA));
  assert.deepEqual(await assign(manager, input), { assigned: 1, counts: [1] });
  await assert.rejects(assign(manager, { ...input, desk: INDONESIA }), { status: 403 });
  await assert.rejects(assign({ ...manager, permissions: [] }, input), { status: 403 });
  eligible = false;
  await assert.rejects(assign(manager, input), { status: 409 });
  assert.equal(read.mock.callCount(), 1);
});

test("Sri Lanka handovers change only desk lead assignments and reject stale or other-desk records", async t => {
  const { transfer } = require("../services/crmClientAssignment");
  const body = { agent: newAssignee, previous: id, desk: SRI_LANKA };
  t.mock.method(mongoose.connection, "transaction", work => work(session));
  let activeRecipient = true;
  t.mock.method(Staff, "updateMany", async (filter, _change, options) => {
    assert.equal(options.session, session);
    if (filter.crmDesk) {
      assert.equal(filter.crmDesk, SRI_LANKA);
      assert.equal(String(filter._id.$in[0]), newAssignee);
      return { matchedCount: activeRecipient ? 1 : 0 };
    }
    assert.deepEqual(filter._id.$in, [id]);
  });
  let matchingLead = true;
  const write = t.mock.method(Lead, "updateOne", async (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(filter.crmDesk, SRI_LANKA);
    assert.equal(String(filter.assignedTo), id);
    assert.equal(filter.status.$ne, "closed");
    assert.equal(String(update.$set.assignedTo), newAssignee);
    assert.deepEqual(update.$addToSet.crmFormerAgents.$each, [id]);
    return { matchedCount: matchingLead ? 1 : 0 };
  });
  t.mock.method(Lead, "exists", filter => {
    assert.equal(filter.crmDesk, SRI_LANKA);
    return { session: async () => false };
  });
  t.mock.method(Lead, "findById", () => assert.fail("Country lead transfer attempted to update the client directory"));
  assert.deepEqual(await transfer(manager, leadId, body), { assignedTo: newAssignee, assignmentPending: false });
  matchingLead = false;
  await assert.rejects(transfer(manager, leadId, body), { status: 409 });
  activeRecipient = false;
  await assert.rejects(transfer(manager, leadId, body), { status: 409 });
  await assert.rejects(transfer(manager, leadId, { ...body, desk: INDONESIA }), { status: 403 });
  assert.equal(write.mock.callCount(), 2);
});

test("moving an active agent releases only old assignments and retains their records", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-11T19:59:59Z") });
  t.mock.method(mongoose.connection, "transaction", work => work(session));
  t.mock.method(Staff, "findOne", filter => {
    assert.equal(String(filter._id), id);
    assert.equal(filter.enabled, true);
    return { select: () => ({ session: () => ({ lean: async () => ({ enabled: true, permissions: ["crm"],
      createdAt: new Date("2026-12-02T00:00:00Z") }) }) }) };
  });
  t.mock.method(Lead, "exists", () => ({ session: async () => false }));
  t.mock.method(Lead, "updateMany", async (filter, update, options) => {
    assert.equal(String(filter.assignedTo), id);
    assert.deepEqual(filter.crmDesk, { $ne: "sri_lanka" });
    assert.deepEqual(update.$set, { assignedTo: null, assignmentPending: false, manualDistributionOnly: true });
    assert.equal(String(update.$addToSet.crmFormerAgents.$each[0]), id);
    assert.equal(options.session, session);
    return { modifiedCount: 3 };
  });
  t.mock.method(Staff, "updateOne", async (filter, update, options) => {
    assert.equal(String(filter._id), id);
    assert.deepEqual(update, { $set: { crmDesk: "sri_lanka", crmCallingMemberships: [
      { desk: "india", from: "2026-12-02", until: "2026-12-11" },
      { desk: "sri_lanka", from: "2026-12-11" },
    ] }, $inc: { crmContactRevision: 1 } });
    assert.equal(options.session, session);
  });
  assert.deepEqual(await moveToDesk(id, SRI_LANKA), { released: 3 });
});

test("Sri Lanka import accepts national numbers and assigns only new leads in the selected desk", async t => {
  assert.equal(deskPhone("077 123 4567", SRI_LANKA), "+94771234567");
  assert.equal(deskPhone("0094771234567", SRI_LANKA), "+94771234567");
  assert.equal(deskPhone("+12025550101", SRI_LANKA), "+12025550101");
  assert.equal(deskPhone("invalid", SRI_LANKA), null);
  t.mock.method(Staff, "exists", async filter => {
    assert.equal(filter.crmDesk, "sri_lanka");
    return { _id: id };
  });
  t.mock.method(Lead.collection, "createIndex", async () => "crm-test-index");
  t.mock.method(Lead, "updateMany", async filter => {
    assert.deepEqual(filter.crmDesk, mainDesk.crmDesk);
    assert.equal(filter.assignedTo, null);
    assert.equal(filter.registrationUserId, null);
    return { modifiedCount: 0 };
  });
  t.mock.method(Lead, "bulkWrite", async operations => {
    const [first, duplicate] = operations.map(item => item.updateOne);
    assert.deepEqual(first.filter, { phone: "+94771234567" });
    assert.deepEqual(Object.keys(first.update), ["$setOnInsert"]);
    assert.equal(first.update.$setOnInsert.crmDesk, "sri_lanka");
    assert.equal(String(first.update.$setOnInsert.assignedTo), id);
    assert.equal(first.update.$setOnInsert.name, "Test lead");
    assert.equal(duplicate.filter.phone, "+94771234568");
    return { upsertedCount: 1 };
  });
  t.mock.method(Lead, "countDocuments", async () => 1);
  const data = await importDeskLeads(SRI_LANKA, id, [
    { phone: "0771234567", name: "Test lead" }, { phone: "+94771234567" },
    { phone: "+94771234568" }, { phone: "invalid" },
  ]);
  assert.deepEqual(data, { imported: 1, moved: 0, assigned: 1, otherDesk: 1, duplicates: 2,
    rejected: [{ row: 5, reason: "Enter a valid Sri Lanka phone number in local or international format." }] });
});

test("Indonesia data bank accepts local and international Indonesian numbers without any agent assigned", async t => {
  assert.equal(deskPhone("0812 3456 7890", INDONESIA), "+6281234567890");
  assert.equal(deskPhone("+94771234567", INDONESIA), null);
  const staff = t.mock.method(Staff, "exists", async () => { throw new Error("Bank import must not assign an agent."); });
  t.mock.method(Lead.collection, "createIndex", async () => "crm-test-index");
  t.mock.method(Lead, "updateMany", async (filter, update) => {
    assert.deepEqual(filter.crmDesk, mainDesk.crmDesk);
    assert.equal(filter.assignedTo, null);
    assert.equal(update.$set.crmDesk, INDONESIA);
    return { modifiedCount: 0 };
  });
  t.mock.method(Lead, "bulkWrite", async operations => {
    assert.equal(operations.length, 1);
    const record = operations[0].updateOne.update.$setOnInsert;
    assert.equal(record.phone, "+6281234567890");
    assert.equal(record.crmDesk, INDONESIA);
    assert.equal(record.source, "Indonesia · Excel / CSV");
    assert.equal(record.assignedTo, null);
    return { upsertedCount: 1 };
  });
  t.mock.method(Lead, "countDocuments", async filter => {
    assert.deepEqual(filter.crmDesk, { $ne: INDONESIA });
    return 0;
  });
  const result = await importDeskLeads(INDONESIA, null, [
    { phone: "081234567890" }, { phone: "006281234567890" }, { phone: "+94771234567" },
  ]);
  assert.equal(staff.mock.callCount(), 0);
  assert.deepEqual(result, { imported: 1, moved: 0, assigned: 0, otherDesk: 0, duplicates: 1,
    rejected: [{ row: 4, reason: "Enter a valid Indonesia phone number in local or international format." }] });
});

test("delegated Sri Lanka bank import retains records in other desks", async t => {
  t.mock.method(Lead.collection, "createIndex", async () => "crm-test-index");
  t.mock.method(Lead, "updateMany", async () => assert.fail("Delegated import should not move leads between desks"));
  t.mock.method(Lead, "bulkWrite", async ([{ updateOne }]) => {
    assert.deepEqual(updateOne.filter, { phone: "+94771234567" });
    assert.equal(updateOne.update.$setOnInsert.crmDesk, SRI_LANKA);
    assert.equal(updateOne.update.$setOnInsert.assignedTo, null);
    assert.equal(updateOne.update.$set, undefined);
    return { upsertedCount: 0 };
  });
  t.mock.method(Lead, "countDocuments", async () => 1);
  const result = await importDeskLeads(SRI_LANKA, null, [{ phone: "0771234567" }], "file", { moveIndiaLeads: false });
  assert.deepEqual(result, { imported: 0, moved: 0, assigned: 0, otherDesk: 1, duplicates: 1, rejected: [] });
});

test("the delegated Data Bank read is limited to Sri Lanka and searches only the visible phone suffix", async t => {
  const { listLeads } = require("../services/crm.service");
  const principal = { ...manager, permissions: ["crm", "crm_data_bank", "crm_sri_lanka_lead_data"] };
  const lookups = t.mock.method(Lead, "find", filter => {
    assert.deepEqual(filter.$and[0], { crmDesk: SRI_LANKA });
    assert.ok(filter.$and[1].$or.some(match => match.phone?.$regex?.endsWith("$")));
    const query = { sort: () => query, skip: () => query, limit: () => query, lean: async () => [] };
    return query;
  });
  t.mock.method(Lead, "countDocuments", async filter => { assert.equal(filter.$and[0].crmDesk, SRI_LANKA); return 0; });
  await listLeads(principal, { search: "XXXXX34567", desk: INDONESIA }, SRI_LANKA);
  await assert.rejects(listLeads(principal, {}, INDONESIA), { status: 403 });
  await assert.rejects(listLeads(manager, {}, SRI_LANKA), { status: 403 });
  assert.equal(lookups.mock.callCount(), 1);
});

test("an Atlas storage limit explains why the country import stopped", async t => {
  t.mock.method(console, "warn", () => {});
  t.mock.method(Lead, "updateMany", async () => {
    throw new mongoose.mongo.MongoServerError({ code: 8000, message: "you are over your space quota, using 513 MB of 512 MB" });
  });
  await assert.rejects(importDeskLeads(INDONESIA, null, [{ phone: "081234567890" }]), {
    status: 503,
    message: "The CRM database reached its storage limit. Previously saved leads are available in the Data Bank.",
  });
});

test("a waiting Sri Lanka agent receives a fresh lead from the Sri Lanka Data Bank only", async t => {
  const AssignmentLock = require("../models/CrmAssignmentLock");
  const { distribute } = require("../services/crm.service");
  const leadId = "64a18b33dd4fb15a2b01c002";
  t.mock.method(AssignmentLock, "updateOne", async filter => assert.equal(filter._id, "sri-lanka-leads"));
  t.mock.method(AssignmentLock, "deleteOne", async () => ({}));
  t.mock.method(Staff, "find", filter => {
    assert.equal(filter.crmDesk, "sri_lanka");
    assert.equal(filter.crmIndiaVoiceDeskphone, undefined);
    return { select: () => ({ sort: () => ({ lean: async () => [{ _id: id, crmDesk: "sri_lanka" }] }) }) };
  });
  t.mock.method(Lead, "aggregate", async stages => {
    assert.equal(stages[0].$match.crmDesk, "sri_lanka");
    return [];
  });
  t.mock.method(Lead, "find", filter => {
    assert.equal(filter.crmDesk, "sri_lanka");
    assert.equal(filter.assignedTo, null);
    return { sort: () => ({ limit: () => ({ select: () => ({ lean: async () => [{ _id: leadId }] }) }) }) };
  });
  t.mock.method(Lead, "bulkWrite", async ([{ updateOne }]) => {
    assert.equal(updateOne.filter.crmDesk, "sri_lanka");
    assert.equal(updateOne.filter._id, leadId);
    assert.equal(updateOne.update.$set.assignedTo, id);
    return { modifiedCount: 1 };
  });
  assert.deepEqual(await distribute("sri_lanka"), { assigned: 1 });
});

test("WhatsApp desk intake leaves numbers already assigned in another desk with their existing owner", async t => {
  t.mock.method(Staff, "exists", async () => ({ _id: id }));
  t.mock.method(Lead.collection, "createIndex", async () => "crm-test-index");
  t.mock.method(Lead, "findOneAndUpdate", (filter, update) => {
    assert.deepEqual(filter, { phone: "+94771234567" });
    assert.deepEqual(Object.keys(update), ["$setOnInsert"]);
    assert.equal(update.$setOnInsert.crmDesk, "sri_lanka");
    return { select: () => ({ lean: async () => ({ assignedTo: "64a18b33dd4fb15a2b01c002" }) }) };
  });
  assert.equal(await whatsappDeskLead(id, "+94771234567", new Date()), null);
});

test("Voiger can retrieve a dialable number only for a Sri Lanka caller's assigned leads", async t => {
  const leadId = "64a18b33dd4fb15a2b01c002";
  const agent = { id, adminRole: "agent", crmDesk: "sri_lanka", permissions: ["crm"] };
  let eligible = true;
  const find = t.mock.method(Lead, "findOne", filter => {
    assert.equal(String(filter._id), leadId);
    assert.equal(String(filter.assignedTo), id);
    assert.equal(filter.crmDesk, "sri_lanka");
    assert.deepEqual(filter.status, { $ne: "closed" });
    assert.deepEqual(filter.lastOutcome, { $nin: ["do_not_call", "number_not_in_use"] });
    return { select: fields => {
      assert.equal(fields, "phone");
      return { lean: async () => eligible ? { phone: "+94771234567" } : null };
    } };
  });
  await assert.rejects(dialableVoigerLead({ ...agent, crmDesk: null }, leadId), { status: 403 });
  await assert.rejects(dialableVoigerLead({ ...agent, permissions: ["crm_view"] }, leadId), { status: 403 });
  assert.equal(find.mock.callCount(), 0);
  assert.deepEqual(await dialableVoigerLead(agent, leadId), { phone: "+94771234567" });
  eligible = false;
  await assert.rejects(dialableVoigerLead(agent, leadId), { status: 404 });
});

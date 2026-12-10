const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Staff = require("../models/AdminAccount");
const Lead = require("../models/CrmLead");
const { dialableVoigerLead, importDeskLeads, moveToDesk, sriLankaPhone, whatsappDeskLead } = require("../services/crmSriLankaDesk.service");

const id = "64a18b33dd4fb15a2b01c001";
const session = { id: "desk-transaction" };

test("moving an active agent releases only old assignments and retains their records", async t => {
  t.mock.method(mongoose.connection, "transaction", work => work(session));
  t.mock.method(Staff, "findOne", filter => {
    assert.equal(String(filter._id), id);
    assert.equal(filter.enabled, true);
    return { select: () => ({ session: () => ({ lean: async () => ({}) }) }) };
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
    assert.deepEqual(update, { $set: { crmDesk: "sri_lanka" }, $inc: { crmContactRevision: 1 } });
    assert.equal(options.session, session);
  });
  assert.deepEqual(await moveToDesk(id), { released: 3 });
});

test("Sri Lanka import accepts national numbers and assigns only new leads in the selected desk", async t => {
  assert.equal(sriLankaPhone("077 123 4567"), "+94771234567");
  assert.equal(sriLankaPhone("0094771234567"), "+94771234567");
  assert.equal(sriLankaPhone("+12025550101"), "+12025550101");
  assert.equal(sriLankaPhone("invalid"), null);
  t.mock.method(Staff, "exists", async filter => {
    assert.equal(filter.crmDesk, "sri_lanka");
    return { _id: id };
  });
  t.mock.method(Lead.collection, "createIndex", async () => "crm-test-index");
  t.mock.method(Lead, "updateMany", async filter => {
    assert.deepEqual(filter.crmDesk, { $ne: "sri_lanka" });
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
  const data = await importDeskLeads(id, [
    { phone: "0771234567", name: "Test lead" }, { phone: "+94771234567" },
    { phone: "+94771234568" }, { phone: "invalid" },
  ]);
  assert.deepEqual(data, { imported: 1, moved: 0, assigned: 1, otherDesk: 1, duplicates: 2,
    rejected: [{ row: 5, reason: "Enter a valid phone number in Sri Lanka local or international format." }] });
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

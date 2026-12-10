const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Staff = require("../models/AdminAccount");
const Lead = require("../models/CrmLead");
const { importDeskLeads, moveToDesk, sriLankaPhone, whatsappDeskLead } = require("../services/crmSriLankaDesk.service");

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
  assert.deepEqual(data, { imported: 1, assigned: 1, otherDesk: 1, duplicates: 2,
    rejected: [{ row: 5, reason: "Enter a valid phone number in Sri Lanka local or international format." }] });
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

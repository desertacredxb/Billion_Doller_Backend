const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Lead = require("../models/CrmLead");
const User = require("../models/User");
const Account = require("../models/account.model");
const AuditLog = require("../models/AuditLog");
const mobile = require("../services/crmMobile.service");

const leadId = "000000000000000000000031";
const userId = "000000000000000000000032";
const actor = { id: "000000000000000000000033", adminRole: "manager", permissions: ["crm"], email: "agent@example.invalid" };
const owner = { ...actor, adminRole: "owner" };
const phone = "+12025550173";
const session = {};
const query = row => ({
  select() { return this; },
  session(value) { assert.equal(value, session); return this; },
  lean: async () => row,
  then(resolve) { resolve(row); },
});

function setup(t) {
  const previous = process.env.BDFX_CRM_PRIVATE_CONTACTS;
  process.env.BDFX_CRM_PRIVATE_CONTACTS = "true";
  t.after(() => { if (previous === undefined) delete process.env.BDFX_CRM_PRIVATE_CONTACTS; else process.env.BDFX_CRM_PRIVATE_CONTACTS = previous; });
  t.mock.method(mongoose.connection, "transaction", action => action(session));
  t.mock.method(Lead.collection, "createIndex", async () => {});
  return t.mock.method(AuditLog, "create", async ([event], options) => {
    assert.equal(options.session, session);
    assert.equal(event.actorId, actor.id);
    assert.equal(event.targetId, leadId);
    assert.deepEqual(event.details.changedFields, ["phone"]);
    assert.ok(event.occurredAt instanceof Date);
    assert.doesNotMatch(JSON.stringify(event), /2025550173/);
  });
}

test("assigned staff can fill a blank mobile once and only the owner can change it", async t => {
  const audit = setup(t);
  let existing = "";
  const lookup = t.mock.method(Lead, "findOne", filter => {
    assert.equal(String(filter._id), leadId);
    if (filter.assignedTo) assert.equal(String(filter.assignedTo), actor.id);
    return query({ phone: existing });
  });
  t.mock.method(User, "exists", () => query(null));
  const update = t.mock.method(Lead, "findOneAndUpdate", (filter, change, options) => {
    assert.equal(options.session, session);
    assert.ok(options.runValidators);
    assert.ok(filter.$or.some(rule => rule["dialRequest.state"]?.$ne === "pending"));
    if (filter.assignedTo) assert.ok(filter.phone.$in.includes(null));
    else assert.equal(filter.phone, existing);
    existing = change.$set.phone;
    return query({ _id: leadId, phone: existing });
  });
  assert.deepEqual(await mobile.updateLeadMobile(actor, leadId, { phone: "+1 (202) 555-0173" }, "request-1"), { phone });
  await assert.rejects(mobile.updateLeadMobile(actor, leadId, { phone: "+12025550174" }), { status: 409 });
  await assert.rejects(mobile.updateLeadMobile(owner, leadId, { phone: "+12025550174", previous: null }), { status: 409 });
  assert.deepEqual(await mobile.updateLeadMobile(owner, leadId, { phone: "+12025550174", previous: phone }), { phone: "+12025550174" });
  lookup.mock.mockImplementation(() => query(null));
  await assert.rejects(mobile.updateLeadMobile(actor, leadId, { phone }), { status: 404 });
  await assert.rejects(mobile.updateLeadMobile({ ...actor, permissions: ["crm_view"] }, leadId, { phone }), { status: 403 });
  assert.equal(update.mock.callCount(), 2);
  assert.deepEqual(audit.mock.calls.map(call => call.arguments[0][0].event), ["crm:mobile-added", "crm:mobile-corrected"]);
});

test("a blank assigned website user gets an audited CRM dial record without changing their portal phone", async t => {
  const audit = setup(t);
  const lock = t.mock.method(User, "findOneAndUpdate", (filter, update, options) => {
    assert.equal(String(filter._id), userId);
    assert.equal(String(filter.crmAssignedAgent), actor.id);
    assert.ok(filter.phone.$in.includes(null));
    assert.equal(options.session, session);
    assert.deepEqual(update, { $inc: { crmMobileRevision: 1 } });
    return query({ fullName: "Example Client", email: "client@example.invalid" });
  });
  let linked = false;
  t.mock.method(Lead, "exists", () => query(linked ? { _id: leadId } : null));
  t.mock.method(User, "exists", () => query(null));
  t.mock.method(Account, "exists", () => query(null));
  const create = t.mock.method(Lead, "create", async ([lead], options) => {
    assert.equal(options.session, session);
    assert.equal(String(lead.clientId), userId);
    assert.equal(String(lead.assignedTo), actor.id);
    assert.equal(lead.phone, phone);
    linked = true;
    return [{ ...lead, _id: leadId, status: "new" }];
  });
  const result = await mobile.addAssignedUserMobile(actor, userId, phone);
  assert.equal(result.lead.phone, phone);
  await assert.rejects(mobile.addAssignedUserMobile(actor, userId, "+12025550174"), { status: 409 });
  lock.mock.mockImplementation(() => query(null));
  await assert.rejects(mobile.addAssignedUserMobile(actor, userId, phone), { status: 409 });
  await assert.rejects(mobile.addAssignedUserMobile(actor, userId, "+971501234567"), { status: 409 });
  assert.equal(create.mock.callCount(), 1);
  assert.equal(audit.mock.callCount(), 1);
});

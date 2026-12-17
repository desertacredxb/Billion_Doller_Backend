const test = require("node:test");
const assert = require("node:assert/strict");
const { createIbBalance, reportBroker, referralFilter } = require("../controllers/ibClientBalance");
const { permissionForRequest } = require("../services/adminPolicy");
const { mine, assign, options } = require("../services/crmClientAssignment");
const mongoose = require("mongoose");
const Staff = require("../models/AdminAccount");
const Lead = require("../models/CrmLead");
const User = require("../models/User");
const id = "000000000000000000000001", staffId = "000000000000000000000002";
const other = "000000000000000000000003", broker = { _id: other, referralCode: "TEST" };
const query = value => ({ select() { return this; }, session() { return this; }, limit() { return this; }, sort() { return this; }, lean: async () => value });

test("IB data follows the authenticated referral and the live USD client account", async () => {
  const principal = { email: "partner@example.invalid", id, isAdmin: false };
  let ownsUser = true, ownsAccount = true, reads = 0;
  const endpoint = createIbBalance({
    brokers: { findOne(filter) { assert.deepEqual(filter, { email: principal.email, $or: [{ user: id }, { user: null }], status: "approved" }); return query(broker); } },
    users: { exists(filter) { assert.deepEqual(filter, { _id: id, ...referralFilter(broker) }); return ownsUser; } },
    accounts: { exists(filter) { assert.deepEqual(filter, { user: id, accountType: "LIVE", userType: "CLIENT", currency: "USD", accountNo: 12345 }); return ownsAccount; } },
    read: async () => { reads++; return { balance: -2.75, checkedAt: "test" }; },
  });
  const res = { set() {}, sendStatus(n) { this.code=n; }, json(data) { this.data=data; } };
  const req = { principal, params: { login: "12345", clientId: id }, query: { ibId: other } };
  await endpoint(req, res, assert.fail); assert.equal(res.data.balance,-2.75);
  ownsUser=false; await endpoint(req, res, assert.fail); assert.equal(res.code,404);
  ownsUser=true; ownsAccount=false; await endpoint(req, res, assert.fail); assert.equal(res.code,404);
  assert.equal(reads,1);
});

test("global IB reports require a separate read permission, including when a broker ID is known", async () => {
  const staff = { adminRole: "manager", isAdmin: true, permissions: ["crm","client_balances"] };
  assert.equal(await reportBroker(staff, other), null);
  assert.equal(await reportBroker({isAdmin:false,email:"example@example.invalid"}, other), null);
  const brokers = { findOne(filter) { assert.deepEqual(filter, { _id: other, status:"approved" }); return query(broker); } };
  assert.equal(await reportBroker({ ...staff, permissions:["ib_funding_view"] },other,brokers), broker);
  assert.equal(permissionForRequest({method:"GET",originalUrl:"/api/crm/ib-reports/"+other+"/funding"}),"ib_funding_view");
  assert.notEqual(permissionForRequest({method:"PATCH",originalUrl:"/api/crm/team/"+other+"/ib"}),"ib_funding_view");
});

test("user assignment moves its linked lead and portfolio atomically and preserves the original referrer", async t => {
  const writes = [];
  t.mock.method(Staff, "updateMany", async (filter, update, opts) => { assert.deepEqual(filter._id.$in, [other]); assert.equal(update.$inc.crmContactRevision, 1); assert.ok(opts.session.test); });
  t.mock.method(mongoose.connection,"transaction",async fn=>fn({ test:true }));
  t.mock.method(Staff,"find",()=>query([{_id:staffId}]));
  t.mock.method(User,"findById",()=>query({_id:id,crmAssignedAgent:other}));
  let pending = false;
  t.mock.method(Lead,"find",()=>query([{_id:other,registrationUserId:id,assignedTo:other,dialRequest: pending ? {state:"pending",startedAt:new Date()} : null}]));
  t.mock.method(User,"updateOne",async (filter,update,opts)=>{ assert.ok(opts.session.test); writes.push(update); });
  t.mock.method(Lead,"updateOne",async (filter,update,opts)=>{ assert.ok(opts.session.test); writes.push(update); });
  assert.deepEqual(await assign(id,{previous:other,agent:staffId}),{assignedTo:staffId});
  assert.deepEqual(writes.map(w => w.$addToSet.crmFormerAgents.$each), [[other], [other]]);
  assert.deepEqual(writes.map(w=>Object.keys(w.$set).sort()),[["assignedAt","assignedTo","assignmentPending"],["crmAssignedAgent"]]);
  await assert.rejects(assign(id,{previous:null,agent:staffId}),{status:409});
  pending=true;await assert.rejects(assign(id,{previous:other,agent:staffId}),{status:409});
  assert.equal(writes.length,2);
  await assert.rejects(mine({adminRole:"manager",permissions:["crm_view"]},{}),{status:403});
  await assert.rejects(options(Array(102).fill(id).join(",")),{status:400});
});


test("delegated assignment grants only the directory and assignment endpoints", () => {
  const { canAssignCrm } = require("../services/adminPolicy");
  for (const path of ["/lead-assignments", "/client-assignments?ids=" + id])
    assert.equal(permissionForRequest({ method: "GET", originalUrl: "/api/crm" + path }), "crm_assign");
  for (const path of ["/client-assignments/" + id, "/leads/" + id + "/assignment"])
    assert.equal(permissionForRequest({ method: "PATCH", originalUrl: "/api/crm" + path }), "crm_assign");
  for (const [method, path] of [["POST", "/distributions"], ["PATCH", "/team/" + id + "/9ance"], ["PATCH", "/team/" + id + "/ib"], ["PATCH", "/leads/" + id + "/name"]])
    assert.notEqual(permissionForRequest({ method, originalUrl: "/api/crm" + path }), "crm_assign");
  assert.equal(canAssignCrm({ adminRole: "manager", permissions: ["crm", "crm_view", "crm_team"] }), false);
  assert.equal(canAssignCrm({ adminRole: "manager", permissions: ["crm_assign"] }), true);
  assert.equal(canAssignCrm({ adminRole: "owner" }), true);
});

test("the assignment directory includes active agents awaiting dialer setup and returns only handover fields", async t => {
  const { listLeads } = require("../services/crmClientAssignment");
  const { staffFilter } = require("../services/crm.service");
  const { mainDesk } = require("../services/crmDeskScope");
  const sample = { _id: id, leadId: "TEST-LEAD", contactName: "Test lead", phone: "+10000000000", assignedTo: null, lastNote: "private" };
  t.mock.method(Staff, "find", filter => {
    assert.deepEqual(filter, { ...staffFilter, ...mainDesk });
    return query([{ _id: staffId, fullName: "Agent", crmIndiaVoiceSipUser: "omit" }]);
  });
  let filter;
  t.mock.method(Lead, "find", f => {
    filter = f;
    const q = query([sample]); q.skip = () => q;
    return q;
  });
  t.mock.method(Lead, "countDocuments", async () => 1);
  const data = await listLeads({ page: 1, search: "TEST", agent: "unassigned" });
  assert.equal(filter.assignedTo, null);
  assert.equal(filter.status.$ne, "closed");
  assert.deepEqual(filter.lastOutcome.$nin, ["do_not_call", "number_not_in_use"]);
  assert.deepEqual(data.agents, [{ id: staffId, name: "Agent" }]);
  assert.deepEqual(data.rows, [{ id, leadId: "TEST-LEAD", name: "Test lead", phone: "+10000000000", assignedTo: null }]);
});

test("assigned user cards resolve only the recipient's unambiguous CRM lead and its saved outcome", async t => {
  const users = [{ _id: id, fullName: "Example" }, { _id: other, fullName: "Unlinked" }];
  const linked = { _id: staffId, registrationUserId: id, assignedTo: staffId, status: "closed", lastOutcome: "not_interested" };
  let leads = [linked];
  t.mock.method(User, "find", filter => {
    assert.equal(String(filter.crmAssignedAgent), staffId);
    const result = query(users); result.skip = () => result;
    return result;
  });
  t.mock.method(User, "countDocuments", async () => 2);
  t.mock.method(Lead, "find", filter => {
    assert.equal(String(filter.assignedTo), staffId);
    assert.deepEqual(filter.$or[0].registrationUserId.$in, [id, other]);
    return query(leads);
  });
  const principal = { adminRole: "manager", id: staffId, permissions: ["crm"] };
  let { rows } = await mine(principal, {});
  assert.equal(rows[0].lead.id, staffId);
  assert.equal(rows[0].lead.outcome, "not_interested");
  assert.equal(rows[1].lead, null);
  leads = [linked, { ...linked, _id: other }];
  assert.equal((await mine(principal, {})).rows[0].lead, null);
});

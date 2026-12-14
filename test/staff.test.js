const test = require("node:test");
const assert = require("node:assert/strict");
const { createAccessControl } = require("../middleware/accessControl");
const { createController, validateManager } = require("../controllers/staffController");
const { PERMISSIONS } = require("../services/adminPolicy");
const ownerId = "111111111111111111111111", managerId = "222222222222222222222222";
const response = () => ({ code: 200, status(value) { this.code = value; return this; }, set() { return this; }, json(value) { this.data = value; return this; } });

function managerRequest(path, overrides = {}) {
  return { method: "PATCH", originalUrl: path, user: { kind: "admin", email: "manager@example.invalid", sub: managerId, version: 2, iss: "bdfx-auth", aud: "bdfx-admin", role: "owner", permissions: PERMISSIONS }, ...overrides };
}
function accessFor(admin) { return createAccessControl({ admins: { findOne: async query => query.authVersion === 2 ? admin : null } }); }
const manager = () => ({ _id: managerId, email: "manager@example.invalid", role: "manager", enabled: true, invitedBy: ownerId, permissions: ["support"], authVersion: 2 });

test("manager permissions come from the database and cannot be expanded with JWT role or permission claims", async () => {
  process.env.ADMIN_EMAILS = "owner@example.invalid";
  const req = managerRequest("/api/tickets/one/333333333333333333333333");
  let allowed = false;
  await accessFor(manager()).principal(req, response(), () => { allowed = true; });
  assert.equal(allowed, true); assert.equal(req.principal.adminRole, "manager");
  assert.deepEqual(req.principal.permissions, ["support"]);
  for (const path of ["/api/payment/approve/test", "/api/auth/users", "/api/ib", "/api/blogs", "/api/staff", "/api/operations/audit"]) {
    const res = response();
    await accessFor(manager()).principal(managerRequest(path), res, () => assert.fail(`manager reached ${path}`));
    assert.equal(res.code, 403, path);
  }
});

test("disabling a manager or changing the session version revokes existing tokens immediately", async () => {
  for (const admin of [{ ...manager(), enabled: false }, { ...manager(), invitedBy: undefined }, { ...manager(), role: "owner" }]) {
    const res = response(); await accessFor(admin).principal(managerRequest("/api/auth/admin/session"), res, () => assert.fail("revoked manager accepted"));
    assert.equal(res.code, 401);
  }
  const res = response(); await accessFor(manager()).principal(managerRequest("/api/auth/admin/session", { user: { ...managerRequest("").user, version: 1 } }), res, () => assert.fail("stale manager session accepted"));
  assert.equal(res.code, 401);
});

test("only an owner can manage staff, and new manager input cannot assign owner status or unknown permissions", () => {
  const res = response(); accessFor(manager()).owner({ principal: { isAdmin: true, adminRole: "manager" } }, res, () => assert.fail("manager granted staff access"));
  assert.equal(res.code, 403);
  process.env.ADMIN_EMAILS = "owner@example.invalid";
  const value = validateManager({ fullName: "Support Manager", email: "MANAGER@example.invalid", permissions: ["support", "support"], role: "owner", passwordHash: "injected" });
  assert.deepEqual(value.permissions, ["support"]); assert.equal(value.role, undefined); assert.equal(value.passwordHash, undefined);
  for (const patch of [{ email: "owner@example.invalid" }, { permissions: ["owner"] }, { permissions: [] }, { email: { $ne: null } }]) assert.throws(() => validateManager({ fullName: "Manager", email: "manager@example.invalid", permissions: ["support"], ...patch }));
});

test("manager creation records the inviting owner and returns no password or code", async () => {
  let saved;
  const controller = createController({ admins: { exists: async () => null, create: async value => { saved = { _id: managerId, ...value }; return saved; } } });
  const req = { principal: { id: ownerId, adminRole: "owner" }, body: { fullName: "Support Manager", email: "manager@example.invalid", permissions: ["support"] } }, res = response();
  await controller.create(req, res, error => { throw error; });
  assert.equal(res.code, 201); assert.equal(saved.invitedBy, ownerId); assert.equal(saved.role, "manager");
  assert.equal(res.data.data.setupComplete, false); assert.equal(res.data.data.passwordHash, undefined);
  assert.equal(req.auditEvent, "staff.created"); assert.equal(req.auditTargetId, managerId);
});

test("changing manager access clears pending challenges and invalidates existing sessions", async () => {
  let update;
  const controller = createController({ admins: { findOne: () => ({ lean: async () => manager() }), findOneAndUpdate: (_filter, value) => { update = value; return { select: async () => ({ ...manager(), enabled: false }) }; } } });
  const res = response(); await controller.update({ principal: { id: ownerId, adminRole: "owner" }, params: { id: managerId }, body: { enabled: false } }, res, error => { throw error; });
  assert.equal(res.code, 200); assert.equal(update.$inc.authVersion, 1); assert.equal(update.$unset.otpHash, 1);
  assert.equal(res.data.data.enabled, false);
});

test("disabling and re-enabling a caller closes and reopens their quota on the Dubai effective day", async t => {
  const Shift = require("../models/CrmShift");
  t.mock.method(Shift, "updateMany", async () => ({}));
  let date = new Date("2026-12-11T20:01:00Z");
  let account = { ...manager(), permissions: ["crm"], crmContactRevision: 3, crmDesk: "sri_lanka", createdAt: new Date("2026-12-05T00:00:00Z") };
  const controller = createController({ now: () => date, admins: {
    findOne: () => ({ lean: async () => account }),
    findOneAndUpdate(filter, update) {
      assert.equal(filter.authVersion, account.authVersion);
      assert.equal(filter.crmContactRevision, account.crmContactRevision);
      account = { ...account, ...update.$set, authVersion: account.authVersion + 1 };
      return { select: async () => account };
    },
  } });
  const setEnabled = async enabled => {
    const res = response();
    await controller.update({ principal: { id: ownerId, adminRole: "owner" }, params: { id: managerId }, body: { enabled } }, res, error => { throw error; });
    assert.equal(res.code, 200);
  };
  await setEnabled(false);
  const first = { desk: "sri_lanka", from: "2026-12-05", until: "2026-12-12" };
  assert.deepEqual(account.crmCallingMemberships, [first]);
  date = new Date("2026-12-14T01:00:00Z");
  await setEnabled(true);
  assert.deepEqual(account.crmCallingMemberships, [first, { desk: "sri_lanka", from: "2026-12-14" }]);
});

test("configured bootstrap managers get separate identities without passwords or emails, and restarts preserve disabled status", async () => {
  const { createBootstrap } = require("../services/adminBootstrap.service");
  const state = { row: null, entries: [] };
  const run = createBootstrap({ owners: () => ["owner@example.invalid"], emails: () => "manager@example.invalid, owner@example.invalid",
    admins: { findOneAndUpdate: async () => ({ _id: ownerId }), updateOne: async (_filter, update) => {
      if (state.row) return { matchedCount: 1 };
      state.row = { _id: managerId, ...update.$setOnInsert }; return { upsertedId: managerId };
    } }, logs: { create: async entry => state.entries.push(entry) } });
  await run();
  assert.equal(state.row.email, "manager@example.invalid");
  assert.equal(state.row.invitedBy, ownerId);
  assert.deepEqual(state.row.permissions, PERMISSIONS.filter(permission => !["website_analytics", "crm_view", "crm_team", "trading_approval", "portal_approval", "client_balances", "ib_funding_view", "crm_assign", "ib_approval", "crm_lead_data", "crm_data_bank", "crm_staff", "crm_sales_team", "crm_sri_lanka_reports", "crm_sri_lanka_assign", "crm_sri_lanka_lead_data"].includes(permission)));
  assert.equal(state.entries[0].details.permissions.includes("website_analytics"), false);
  assert.equal(state.row.passwordHash, undefined); assert.equal(state.entries.length, 1);
  state.row.enabled = false; await run();
  assert.equal(state.row.enabled, false); assert.equal(state.entries.length, 1);
});

test("a report-only team leader can view team metrics without accessing lead records", async () => {
  const leader = accessFor({ ...manager(), permissions: ["crm_team"] });
  let allowed = false;
  await leader.principal(managerRequest("/api/crm/overview", { method: "GET" }), response(), () => { allowed = true; });
  assert.equal(allowed, true);
  const denied = response();
  await leader.principal(managerRequest("/api/crm/leads", { method: "GET" }), denied, () => assert.fail("team leader read contact records"));
  assert.equal(denied.code, 403);
});

test("Sri Lanka reporting is an explicit read grant limited to Sri Lanka team reports", async () => {
  const viewer = accessFor({ ...manager(), permissions: ["crm_sri_lanka_reports"] });
  for (const path of ["overview", "calling-period", "sales-targets"]) {
    let allowed = false;
    await viewer.principal(managerRequest("/api/crm/" + path, { method: "GET", query: { desk: "sri_lanka" } }), response(), () => { allowed = true; });
    assert.equal(allowed, true, path);
    for (const query of [{}, { desk: "indonesia" }]) {
      const denied = response();
      await viewer.principal(managerRequest("/api/crm/" + path, { method: "GET", query }), denied, () => assert.fail(path));
      assert.equal(denied.code, 403);
    }
  }
  for (const [method, path] of [["GET", "leads"], ["GET", "sri-lanka"], ["GET", "data-banks"],
    ["POST", "sri-lanka/import"], ["POST", "sri-lanka/distribute"], ["PUT", "sri-lanka/agents/" + managerId]]) {
    const denied = response();
    await viewer.principal(managerRequest("/api/crm/" + path, { method, query: { desk: "sri_lanka" } }), denied, () => assert.fail(path));
    assert.equal(denied.code, 403);
  }
});

test("Sri Lanka lead assignment access is limited to the desk and its lead assignment routes", async () => {
  const lead = "333333333333333333333333";
  const assignee = accessFor({ ...manager(), permissions: ["crm_sri_lanka_assign"] });
  const reportViewer = accessFor({ ...manager(), permissions: ["crm_sri_lanka_reports"] });
  const assignments = [["GET", "distributions/options"], ["GET", "distributions/sources"], ["GET", "lead-assignments"],
    ["POST", "distributions"], ["PATCH", `leads/${lead}/assignment`]];
  for (const [method, path] of assignments) {
    const where = method === "GET" ? "query" : "body";
    const request = desk => managerRequest("/api/crm/" + path, { method, [where]: { desk } });
    let allowed = false;
    await assignee.principal(request("sri_lanka"), response(), () => { allowed = true; });
    assert.equal(allowed, true, path);
    for (const desk of [undefined, "india", "indonesia", ["sri_lanka"]]) {
      const denied = response();
      await assignee.principal(request(desk), denied, () => assert.fail(path));
      assert.equal(denied.code, 403, path);
    }
    const denied = response();
    await reportViewer.principal(request("sri_lanka"), denied, () => assert.fail(path));
    assert.equal(denied.code, 403, path);
  }
  for (const [method, path] of [["GET", "overview"], ["GET", "sri-lanka"], ["GET", "data-banks"],
    ["POST", "sri-lanka/import"], ["PUT", "sri-lanka/agents/" + managerId], ["PATCH", "client-assignments/" + lead]]) {
    const denied = response();
    await assignee.principal(managerRequest("/api/crm/" + path, { method, query: { desk: "sri_lanka" }, body: { desk: "sri_lanka" } }),
      denied, () => assert.fail(path));
    assert.equal(denied.code, 403, path);
  }
});

test("CRM view-only staff can read the team records but cannot change or dial leads", async () => {
  const lead = "333333333333333333333333";
  const viewer = accessFor({ ...manager(), permissions: ["crm_view"] });
  for (const path of ["/api/crm/overview", "/api/crm/leads?view=do_not_call", `/api/crm/leads/${lead}/history`]) {
    let allowed = false;
    await viewer.principal(managerRequest(path, { method: "GET" }), response(), () => { allowed = true; });
    assert.equal(allowed, true, path);
  }
  for (const [method, path] of [["POST", "/api/crm/distribute"], ["POST", "/api/crm/dial-by-number"], ["POST", "/api/crm/assistant"],
    ["POST", "/api/crm/assistant/transcribe"], ["PATCH", `/api/crm/leads/${lead}/name`], ["POST", `/api/crm/leads/${lead}/outcome`]]) {
    const res = response();
    await viewer.principal(managerRequest(path, { method }), res, () => assert.fail(`viewer could write ${path}`));
    assert.equal(res.code, 403, path);
  }
});

test("dual-desk manager lead data grants are evaluated by desk and by operation", async () => {
  const router = require("../routes/crmRoutes");
  const routes = [["GET", "/sri-lanka"], ["POST", "/sri-lanka/import"], ["POST", "/sri-lanka/distribute"]];
  const indiaGrants = ["crm", "crm_data_bank", "crm_lead_data", "crm_assign", "crm_team"];
  const india = accessFor({ ...manager(), permissions: indiaGrants });
  const dual = accessFor({ ...manager(), permissions: [...indiaGrants, "crm_sri_lanka_lead_data"] });
  function routeGuard(method, path) {
    return router.stack.find(layer => layer.route?.path === path && layer.route.methods[method.toLowerCase()]).route.stack[0].handle;
  }
  for (const [method, path] of routes) {
    const req = managerRequest("/api/crm" + path, { method });
    const denied = response();
    await india.principal(req, denied, () => assert.fail("India access granted Sri Lanka lead data"));
    assert.equal(denied.code, 403);
    let allowed = false;
    await dual.principal(req, response(), () => routeGuard(method, path)(req, response(), () => { allowed = true; }));
    assert.equal(allowed, true, path);
  }
  for (const [method, path] of [["GET", "/indonesia"], ["POST", "/indonesia/import"], ["PUT", "/sri-lanka/agents/:id"], ["GET", "/data-banks"]]) {
    const denied = response();
    routeGuard(method, path)({ principal: { adminRole: "manager", isAdmin: true, permissions: [...indiaGrants, "crm_sri_lanka_lead_data"] } },
      denied, () => assert.fail(path));
    assert.equal(denied.code, 403, path);
  }
});

test("trading approval grants lookup and submit without authorizing other client or finance operations", async () => {
  const root = "/api/auth/users/" + managerId;
  const reviewer = accessFor({ ...manager(), permissions: ["trading_approval"] });
  for (const [method, path, expected] of [
    ["GET", "/api/auth/trading-review-client", true], ["POST", root + "/trading-verification", true],
    ["GET", root + "/trading-verification/evidence", false], ["PATCH", root + "/portal-access", false],
    ["GET", "/api/auth/users", false], ["GET", "/api/staff", false], ["GET", "/api/payment/history", false],
  ]) {
    let passed = false;
    const res = response();
    await reviewer.principal(managerRequest(path, { method }), res, () => { passed = true; });
    assert.equal(passed, expected, path);
    if (!expected) assert.equal(res.code, 403);
  }
});

test("portal reviewer has exact lookup and portal decisions without general client, trading or finance rights", async () => {
  const root = "/api/auth/users/" + managerId;
  const reviewer = accessFor({ ...manager(), permissions: ["portal_approval"] });
  for (const [method, path, expected] of [
    ["GET", "/api/auth/portal-review-client", true], ["PATCH", root + "/portal-access", true],
    ["GET", "/api/auth/users", false], ["GET", "/api/auth/trading-review-client", false],
    ["POST", root + "/trading-verification", false], ["GET", "/api/payment/history", false],
  ]) {
    let passed = false;
    const res = response();
    await reviewer.principal(managerRequest(path, { method }), res, () => { passed = true; });
    assert.equal(passed, expected, path);
  }
});

test("IB reviewers can list and approve applications without partner administration or finance", async () => {
  const reviewer = accessFor({ ...manager(), permissions: ["ib_approval"] });
  for (const [method, path, expected] of [
    ["GET", "/api/ib", true], ["PUT", "/api/ib/client%40example.invalid/approve", true],
    ["PUT", "/api/ib/client%40example.invalid/reject", false], ["POST", "/api/ib/update-commission", false],
    ["GET", "/api/payment/history", false], ["GET", "/api/staff", false],
  ]) {
    let allowed = false;
    await reviewer.principal(managerRequest(path, { method }), response(), () => { allowed = true; });
    assert.equal(allowed, expected, path);
  }
});

test("team data access lets a designated CRM caller import leads and distribute batches", () => {
  const router = require("../routes/crmRoutes");
  const { canManageLeadData } = require("../services/adminPolicy");
  const caller = { isAdmin: true, adminRole: "manager", permissions: ["crm", "crm_lead_data"] };
  const owner = { isAdmin: true, adminRole: "owner" };
  const ordinary = { ...caller, permissions: ["crm", "crm_assign"] };
  const viewer = { ...caller, permissions: ["crm_view", "crm_lead_data"] };
  assert.equal(canManageLeadData(owner), true);
  const route = path => router.stack.find(layer => layer.route?.path === path).route.stack[0].handle;
  for (const path of ["/import", "/import/emails", "/distributions/sources", "/distributions/options", "/distributions"]) {
    for (const [principal, expected] of [[caller, true], [owner, true], [ordinary, false], [viewer, false]]) {
      let allowed = false;
      route(path)({ principal }, { sendStatus: code => assert.equal(code, 403) }, () => { allowed = true; });
      assert.equal(allowed, expected, path);
    }
  }
  const res = response();
  route("/import/outcomes")({ principal: caller }, res, () => assert.fail("caller could change another agent's call history"));
  assert.equal(res.code, 403);
});

test("CRM IT management is explicitly granted and limited to CRM agents and their lines", async () => {
  const access = accessFor({ ...manager(), permissions: ["crm_staff"] });
  const actor = { id: managerId, isAdmin: true, adminRole: "manager", permissions: ["crm_staff"] };
  const id = "333333333333333333333333";
  for (const [method, path] of [["GET", "/api/staff"], ["POST", "/api/staff"], ["PATCH", "/api/staff/" + id], ["PATCH", "/api/crm/team/" + id + "/9ance"]]) {
    const req = managerRequest(path, { method });
    let allowed = false;
    await access.principal(req, response(), () => access.crmStaff(req, response(), () => { allowed = true; }));
    assert.equal(allowed, true, path);
    const res = response();
    await accessFor({ ...manager(), permissions: ["crm", "crm_team"] }).principal(managerRequest(path, { method }), res, () => assert.fail("ordinary caller reached staff operations"));
    assert.equal(res.code, 403);
  }
  for (const path of ["/api/operations/audit", "/api/payment/approve/test", "/api/crm/team/" + id + "/ib-wallet"]) {
    const res = response();
    await access.principal(managerRequest(path), res, () => assert.fail("IT manager reached " + path));
    assert.equal(res.code, 403);
  }
  const admins = { exists: async () => false, create: async row => ({ _id: id, ...row }) };
  const controller = createController({ admins });
  for (const permissions of [["finance"], ["crm", "crm_staff"], ["crm"]]) {
    const res = response();
    await controller.create({ principal: actor, body: { fullName: "Test Agent", email: "agent@example.invalid", permissions } }, res, assert.fail);
    assert.equal(res.code, permissions.includes("crm") && permissions.length === 1 ? 201 : 403);
  }
  const crmTargets = { dailyCalls: 75, joiningDate: "2027-01-09", sales: { metric: "ftd", monthlyTarget: 12 } };
  const newAgent = response();
  await controller.create({ principal: actor, body: { fullName: "Test Agent", email: "agent@example.invalid", permissions: ["crm"], crmTargets } }, newAgent, assert.fail);
  assert.equal(newAgent.code, 201);
  assert.deepEqual(newAgent.data.data.crmTargets, crmTargets);
  const invalid = response();
  await controller.create({ principal: actor, body: {
    fullName: "Test Agent", email: "agent@example.invalid", permissions: ["crm"],
    crmTargets: { ...crmTargets, joiningDate: null },
  } }, invalid, assert.fail);
  assert.equal(invalid.code, 400);
  const rejected = response();
  await controller.update({ principal: actor, params: { id }, body: { permissions: ["finance"] } }, rejected, assert.fail);
  assert.equal(rejected.code, 403);
  const targetEdit = response();
  await controller.update({ principal: actor, params: { id }, body: { crmTargets } }, targetEdit, assert.fail);
  assert.equal(targetEdit.code, 403);
  let readFilter;
  admins.findOne = filter => { readFilter = filter; return { lean: async () => ({ ...manager(), _id: id, permissions: ["crm"] }) }; };
  admins.findOneAndUpdate = filter => {
    assert.deepEqual(filter.$and, readFilter.$and);
    assert.deepEqual(filter.$and[1].permissions, ["crm"]);
    assert.deepEqual(filter.$and[0]._id, { $ne: managerId });
    assert.equal(filter._id, id);
    return { select: async () => null };
  };
  const changed = response();
  await controller.update({ principal: actor, params: { id }, body: { enabled: false } }, changed, assert.fail);
  assert.equal(changed.code, 404);
});

test("delegated directory and 9ance writes exclude owners, self and fellow IT managers", async () => {
  const { delegatedCallerFilter } = require("../services/adminPolicy");
  const { setAgent } = require("../services/crmIndiaVoice.service");
  const actor = { id: managerId, adminRole: "manager" };
  const scope = delegatedCallerFilter(actor);
  assert.deepEqual(scope.permissions, { $all: ["crm"], $nin: ["crm_staff"] });
  assert.ok(scope.email.$nin.includes("owner@example.invalid"));
  assert.equal(scope._id.$ne, managerId);
  const controller = createController({ admins: {
    find(filter) { assert.deepEqual(filter, scope); return { select() { return this; }, sort() { return this; }, skip() { return this; }, limit() { return this; }, lean: async () => [] }; },
    countDocuments: async filter => { assert.deepEqual(filter, scope); return 0; },
  } });
  const res = response();
  await controller.list({ principal: actor, query: {} }, res, assert.fail);
  assert.deepEqual(res.data.permissions, ["crm"]);
  await assert.rejects(setAgent(ownerId, { deskphone: "", agentNumber: "" }, { actor, staff: {
    updateOne: async filter => { assert.deepEqual(filter.$and, [scope]); assert.equal(filter.enabled, true); return { matchedCount: 0 }; },
  } }), { status: 404 });
});

test("owners can archive a disabled staff login and restore it without enabling access", async () => {
  const person = { ...manager(), enabled: false };
  const controller = createController({ admins: {
    findOne: () => ({ lean: async () => person }),
    findOneAndUpdate: async (filter, update) => {
      assert.equal(filter.enabled, false);
      assert.equal(filter.email, person.email);
      assert.equal(update.$set?.enabled, undefined);
      assert.ok(update.$set?.archivedAt || update.$unset?.archivedAt);
      return person;
    },
  } });
  for (const archived of [true, false]) {
    const req = { principal: { id: ownerId, adminRole: "owner" }, params: { id: managerId }, body: { archived } };
    const res = response();
    await controller.update(req, res, assert.fail);
    assert.equal(res.code, 200);
    assert.equal(req.auditEvent, archived ? "staff.archived" : "staff.restored");
  }
});

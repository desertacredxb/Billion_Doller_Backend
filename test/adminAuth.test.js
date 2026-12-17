const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { createController } = require("../controllers/adminAuthController");

const now = new Date("2026-10-21T12:00:00Z");
const response = () => ({ code: 200, data: null, status(value) { this.code = value; return this; }, json(value) { this.data = value; return this; }, set() { return this; } });
function fixture() {
  process.env.JWT_SECRET = "test-admin-signing-key-not-a-production-secret";
  delete process.env.ADMIN_OWNER_EMAILS;
  process.env.ADMIN_EMAILS = "admin@example.invalid";
  process.env.ADMIN_OTP_TO_SMTP_USER = "false";
  const state = { admin: null, sent: [] };
  const q = value => ({ select: async () => value, then: (resolve, reject) => Promise.resolve(value).then(resolve, reject) });
  function matches(filter) {
    return state.admin && Object.entries(filter).every(([key, wanted]) => {
      const actual = state.admin[key];
      if (wanted && typeof wanted === "object" && "$ne" in wanted) return actual !== wanted.$ne;
      if (wanted && typeof wanted === "object" && "$gt" in wanted) return actual > wanted.$gt;
      if (wanted && typeof wanted === "object" && "$lt" in wanted) return actual < wanted.$lt;
      return actual === wanted;
    });
  }
  const admins = {
    findOne: filter => q(matches(filter) ? structuredClone(state.admin) : null),
    findOneAndUpdate: (filter, update, options = {}) => {
      if (!matches(filter)) {
        if (!options.upsert) return q(null);
        state.admin = { _id: "111111111111111111111111", email: filter.email, authVersion: 0, ...update.$setOnInsert };
      }
      Object.assign(state.admin, update.$set);
      for (const [key, value] of Object.entries(update.$inc || {})) state.admin[key] = (state.admin[key] || 0) + value;
      for (const key of Object.keys(update.$unset || {})) delete state.admin[key];
      return q(structuredClone(state.admin));
    },
  };
  const controller = createController({ admins, now: () => now, randomCode: () => "123456", send: async mail => { state.sent.push(mail); } });
  const call = async (method, body) => {
    const res = response(); await controller[method]({ body }, res, error => { throw error; }); return res;
  };
  return { state, call, admins };
}

test("unconfigured email cannot enroll an administrator or send an email", async () => {
  const f = fixture();
  const res = await f.call("requestCode", { email: "other@example.invalid" });
  assert.equal(res.code, 200); assert.equal(f.state.admin, null); assert.equal(f.state.sent.length, 0);
  assert.equal((await f.call("verifyCode", { challengeId: res.data.challengeId, code: "123456" })).code, 400);
});

test("first enrollment requires email verification and a new strong password, with only an HMAC stored", async () => {
  const f = fixture();
  const request = await f.call("requestCode", { email: "ADMIN@example.invalid" });
  assert.equal(request.data.requiresPasswordSetup, true);
  assert.equal(f.state.sent.length, 1);
  assert.equal(f.state.admin.otpHash.includes("123456"), false);
  const weak = await f.call("verifyCode", { challengeId: request.data.challengeId, code: "123456", newPassword: "short" });
  assert.equal(weak.code, 400);
  const verified = await f.call("verifyCode", { challengeId: request.data.challengeId, code: "123456", newPassword: "a-new-test-password-123" });
  assert.equal(verified.code, 200);
  assert.ok(await bcrypt.compare("a-new-test-password-123", f.state.admin.passwordHash));
  const claims = jwt.verify(verified.data.token, process.env.JWT_SECRET, { audience: "bdfx-admin", issuer: "bdfx-auth" });
  assert.equal(claims.kind, "admin"); assert.equal(claims.version, 1);
  assert.ok(claims.exp - claims.iat <= 7200);
  assert.equal(verified.data.expiresAt, claims.exp);
  assert.equal(claims.separateCrmSession, true);
  const crm = jwt.verify(verified.data.crmSession.token, process.env.JWT_SECRET, { audience: "bdfx-crm", issuer: "bdfx-auth" });
  assert.equal(crm.exp - claims.iat, 1800);
  assert.equal(crm.version, claims.version);
  assert.equal(crm.exp, verified.data.crmSession.expiresAt);
  assert.equal(verified.data.user.passwordHash, undefined);
  assert.equal((await f.call("verifyCode", { challengeId: request.data.challengeId, code: "123456", newPassword: "a-new-test-password-123" })).code, 400);
});

test("subsequent admin sessions require both the password and a fresh email code", async () => {
  const f = fixture();
  f.state.admin = { _id: "111111111111111111111111", email: "admin@example.invalid", authVersion: 0, passwordHash: await bcrypt.hash("a-test-password-123", 4) };
  const wrong = await f.call("requestCode", { email: "admin@example.invalid", password: "wrong" });
  assert.equal(wrong.code, 401); assert.equal(f.state.sent.length, 0);
  const request = await f.call("requestCode", { email: "admin@example.invalid", password: "a-test-password-123" });
  assert.equal(request.data.requiresPasswordSetup, false);
  assert.equal((await f.call("verifyCode", { challengeId: request.data.challengeId, code: "654321" })).code, 400);
  assert.equal((await f.call("verifyCode", { challengeId: request.data.challengeId, code: "123456" })).code, 200);
});

test("five wrong codes exhaust a challenge, and expired codes cannot issue sessions", async () => {
  const f = fixture();
  const request = await f.call("requestCode", { email: "admin@example.invalid" });
  for (let i = 0; i < 5; i++) assert.equal((await f.call("verifyCode", { challengeId: request.data.challengeId, code: "654321" })).code, 400);
  assert.equal((await f.call("verifyCode", { challengeId: request.data.challengeId, code: "123456", newPassword: "a-test-password-123" })).code, 400);
  const second = await f.call("requestCode", { email: "admin@example.invalid" });
  f.state.admin.otpExpiresAt = new Date(now.getTime() - 1);
  assert.equal((await f.call("verifyCode", { challengeId: second.data.challengeId, code: "123456", newPassword: "a-test-password-123" })).code, 400);
});

test("recovery changes the password and invalidates existing administrator sessions", async () => {
  const f = fixture();
  f.state.admin = { _id: "111111111111111111111111", email: "admin@example.invalid", authVersion: 2, passwordHash: await bcrypt.hash("old-test-password-123", 4) };
  const request = await f.call("requestCode", { email: "admin@example.invalid", resetPassword: true });
  assert.equal(request.data.requiresPasswordSetup, true);
  const result = await f.call("verifyCode", { challengeId: request.data.challengeId, code: "123456", newPassword: "replacement-test-password-123" });
  assert.equal(result.code, 200); assert.equal(f.state.admin.authVersion, 3);
  assert.ok(await bcrypt.compare("replacement-test-password-123", f.state.admin.passwordHash));
});

test("managers receive their own sign-in code and cannot sign in after access is disabled", async () => {
  const f = fixture();
  process.env.ADMIN_OTP_TO_SMTP_USER = "true";
  process.env.EMAIL_USER = "sender@example.invalid";
  f.state.admin = { _id: "111111111111111111111111", email: "manager@example.invalid", role: "manager", invitedBy: "222222222222222222222222", enabled: true, permissions: ["support"], authVersion: 0 };
  const request = await f.call("requestCode", { email: "manager@example.invalid" });
  assert.equal(f.state.sent[0].to, "manager@example.invalid");
  assert.equal(request.data.requiresPasswordSetup, true);
  f.state.admin.enabled = false;
  assert.equal((await f.call("verifyCode", { challengeId: request.data.challengeId, code: "123456", newPassword: "a-test-password-123" })).code, 400);
  const count = f.state.sent.length;
  await f.call("requestCode", { email: "manager@example.invalid" });
  assert.equal(f.state.sent.length, count);
});

test("a valid CRM staff sign-in returns its credentials while attendance storage is delayed", async t => {
  const f = fixture();
  f.state.admin = { _id: "111111111111111111111111", email: "caller@example.invalid", role: "manager", invitedBy: "222222222222222222222222",
    enabled: true, permissions: ["crm"], authVersion: 3, passwordHash: await bcrypt.hash("a-test-password-123", 4) };
  const request = await f.call("requestCode", { email: f.state.admin.email, password: "a-test-password-123" });
  let rejectAttendance;
  let markAttendanceStarted;
  const attendanceStarted = new Promise(resolve => { markAttendanceStarted = resolve; });
  t.mock.method(require("../services/crmAttendance.service"), "checkIn", () => new Promise((_resolve, reject) => {
    rejectAttendance = reject;
    markAttendanceStarted();
  }));
  t.mock.method(console, "warn", () => {});
  const res = response();
  const controller = createController({ admins: f.admins, now: () => now });
  const pending = controller.verifyCode({ body: { challengeId: request.data.challengeId, code: "123456" } }, res, error => { throw error; });
  await attendanceStarted;
  try {
    assert.equal(res.data.user.role, "manager");
    const session = jwt.verify(res.data.crmSession.token, process.env.JWT_SECRET, { audience: "bdfx-crm" });
    assert.equal(session.version, 4);
    assert.equal(f.state.admin.challengeId, undefined);
  } finally {
    rejectAttendance(Object.assign(new Error("Database unavailable"), { name: "MongoServerSelectionError" }));
    await pending;
  }
  assert.equal(res.code, 200);
});

test("a new owner email revokes the legacy arbitrary address without allowing the legacy account to enroll as a manager", async () => {
  const f = fixture();
  f.state.admin = { _id: "111111111111111111111111", email: "admin@example.invalid", authVersion: 0 };
  process.env.ADMIN_OWNER_EMAILS = "new-owner@example.invalid";
  const legacy = await f.call("requestCode", { email: "admin@example.invalid" });
  assert.equal(f.state.sent.length, 0);
  assert.equal((await f.call("verifyCode", { challengeId: legacy.data.challengeId, code: "123456" })).code, 400);
  delete process.env.ADMIN_OWNER_EMAILS;
});

test("CRM activity renews only the CRM session and keeps the original attendance check-in", () => {
  const { issueCrmSession } = require("../services/crmSession");
  const auth = require("../middleware/authMiddleware");
  fixture();
  const now = Math.floor(Date.now() / 1000);
  const renewed = issueCrmSession("caller", "staff@example.invalid", 2, now - 3 * 3600, now);
  function accepts(token, baseUrl, path, method = "GET") {
    let accepted = false;
    auth({ headers: { authorization: "Bearer " + token }, baseUrl, path, method }, response(), () => { accepted = true; });
    return accepted;
  }
  const claims = jwt.verify(renewed.token, process.env.JWT_SECRET);
  assert.equal(claims.iat, now - 3 * 3600);
  assert.equal(claims.exp, now + 1800);
  assert.ok(accepts(renewed.token, "/api/crm", "/calling-period"));
  assert.ok(accepts(renewed.token, "/api/auth", "/admin/session"));
  assert.equal(accepts(renewed.token, "/api/auth", "/admin/session/activity", "POST"), false);
  assert.equal(accepts(renewed.token, "/api/auth", "/users"), false);
  assert.equal(accepts(renewed.token, "/api/payment", "/"), false);
  const expired = issueCrmSession("caller", "staff@example.invalid", 2, now - 3600, now - 1800);
  assert.equal(accepts(expired.token, "/api/crm", "/session/activity", "POST"), false);
  const general = jwt.sign({ kind: "admin", separateCrmSession: true }, process.env.JWT_SECRET, { expiresIn: "2h" });
  assert.equal(accepts(general, "/api/crm", "/overview"), false);
  assert.ok(accepts(general, "/api/operations", "/overview"));
});

test("trusted administrator activity renews the authorized scopes while preserving the login and version", async t => {
  fixture();
  const attendance = require("../services/crmAttendance.service");
  const { permissionForRequest } = require("../services/adminPolicy");
  const auth = require("../middleware/authMiddleware");
  const { issueAdminSession } = require("../services/crmSession");
  const current = Math.floor(Date.now() / 1000);
  const user = { id: "111111111111111111111111", email: "caller@example.invalid", isAdmin: true, adminRole: "manager", permissions: ["crm"] };
  const issued = issueAdminSession(user.id, user.email, 4, current - 7110, current - 7110, true);
  const renewedAt = [];
  t.mock.method(attendance, "recordExpiry", (id, version, deadline) => renewedAt.push([id, version, +deadline]));
  const controller = createController({ now: () => new Date(current * 1000) });
  assert.equal(permissionForRequest({ originalUrl: "/api/auth/admin/session/activity", method: "POST" }), "session");
  const request = { headers: { authorization: "Bearer " + issued.token }, baseUrl: "/api/auth", path: "/admin/session/activity", method: "POST",
    principal: user, body: { idleSeconds: 12 } };
  auth(request, response(), () => {});
  const active = response();
  await controller.renewSession(request, active, error => { throw error; });
  const admin = jwt.verify(active.data.token, process.env.JWT_SECRET, { audience: "bdfx-admin", clockTimestamp: current + 2 * 3600 - 13 });
  const crm = jwt.verify(active.data.crmSession.token, process.env.JWT_SECRET, { audience: "bdfx-crm", clockTimestamp: current });
  assert.equal(admin.iat, current - 7110);
  assert.equal(admin.version, 4);
  assert.equal(admin.exp, current + 7200 - 12);
  assert.equal(crm.iat, admin.iat);
  assert.equal(crm.exp, current + 1800 - 12);
  assert.deepEqual(renewedAt, [[user.id, 4, crm.exp * 1000]]);

  const invalid = response();
  await controller.renewSession({ ...request, body: { idleSeconds: 1800 } }, invalid, error => { throw error; });
  assert.equal(invalid.code, 400);
  const crmOnly = response();
  await controller.renewSession({ ...request, user: crm }, crmOnly, error => { throw error; });
  assert.equal(crmOnly.code, 401);
  const supportOnly = response();
  await controller.renewSession({ ...request, principal: { ...user, permissions: ["support"] } }, supportOnly, error => { throw error; });
  assert.equal(supportOnly.data.crmSession, undefined);
  assert.equal(jwt.decode(supportOnly.data.token).separateCrmSession, undefined);
});

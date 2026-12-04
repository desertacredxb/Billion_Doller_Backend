const test = require("node:test");
const assert = require("node:assert/strict");
const { formerAgents, maskContacts, protectStaffContacts, restrictedContacts } = require("../services/crmContactPrivacy");
const Lead = require("../models/CrmLead");
const User = require("../models/User");
const Call = require("../models/CrmCall");

const leadId = "000000000000000000000031";
const userId = "000000000000000000000032";
const old = "000000000000000000000033";
const next = "000000000000000000000034";
const email = "former-contact@example.invalid";
const digits = "12025550172";
const hidden = { ids: new Set([leadId, userId]), emails: new Set([email]), phones: new Set([digits]) };

test("former agents include each displaced owner once and exclude the receiving agent", () => {
  assert.deepEqual(formerAgents([old, null, old, next], next), [old]);
  assert.deepEqual(formerAgents([next], next), []);
});

test("shared CRM, registered-user and IB rows mask contact variants and keep trading values", () => {
  const row = { _id: userId, email, phone: "+1 (202) 555-0172", contact: { mobileNumber: 1234567890 },
    links: [{ url: "https://example.invalid/?email=" + email }, { url: "https://wa.me/" + digits }, { url: "mailto:" + email.replace("@", "%40") }],
    note: "Write to " + email.toUpperCase() + " or call +1 (202) 555-0172.",
    accountNo: digits, balance: 89.25 };
  const other = { id: next, clientEmail: "unrelated@example.invalid", phone: "+12025550173" };
  const masked = maskContacts([row, other, { clientEmail: email.toUpperCase(), customerPhone: "00" + digits }], hidden);
  assert.equal(masked[0].email, "••••@••••"); assert.equal(masked[0].phone, "••••••");
  assert.equal(masked[0].contact.mobileNumber, "••••••");
  assert.equal(masked[0].balance, 89.25); assert.equal(masked[0].accountNo, digits);
  assert.doesNotMatch(JSON.stringify(masked[0].links), /5550172|former-contact/i);
  assert.doesNotMatch(masked[0].note, /0172|former-contact/i);
  assert.deepEqual(masked[1], other);
  assert.deepEqual(masked[2], { clientEmail: "••••@••••", customerPhone: "••••••" });
  assert.equal(row.email, email);
});

test("old CRM evidence is reconciled with current ownership, including linked registered users", async t => {
  const principal = { id: old, fullName: "Example Agent", email: "staff@example.invalid" };
  t.mock.method(Call, "distinct", async field => field === "lead" ? [leadId] : []);
  const chain = rows => ({ select() { return this; }, lean: async () => rows });
  t.mock.method(Lead, "find", filter => {
    assert.deepEqual(filter.assignedTo.$nin, [null, old]);
    assert.ok(filter.$or.some(f => f.crmFormerAgents === old));
    assert.ok(filter.$or.some(f => f._id?.$in.includes(leadId)));
    return chain([{ _id: leadId, registrationUserId: userId, phone: "+" + digits }]);
  });
  t.mock.method(User, "find", filter => {
    assert.ok(filter.$or.some(f => f._id?.$in.includes(userId) && f.crmAssignedAgent.$ne === old));
    return chain([{ _id: userId, email }]);
  });
  const result = await restrictedContacts(principal);
  assert.deepEqual(result.ids, hidden.ids); assert.deepEqual(result.phones, hidden.phones); assert.deepEqual(result.emails, hidden.emails);
});

test("authorized response masking preserves owners and fails closed for staff", async () => {
  async function run(role, load) {
    return new Promise(resolve => {
      const res = { statusCode: 200, status(n) { this.statusCode = n; return this; },
        json(payload) { resolve([this.statusCode, payload]); } };
      protectStaffContacts(load)({ principal: { id: old, adminRole: role }, originalUrl: "/api/auth/all-users" }, res,
        () => res.json([{ _id: userId, email }]));
    });
  }
  assert.equal((await run("manager", async () => hidden))[1][0].email, "••••@••••");
  assert.equal((await run("manager", async () => ({ ids: new Set(), emails: new Set(), phones: new Set() })))[1][0].email, email);
  assert.equal((await run("owner", () => { throw Error("unexpected lookup"); }))[1][0].email, email);
  assert.equal((await run("manager", async () => { throw Error("lookup failed"); }))[0], 503);
});

test("typed-number dialing can echo only the caller's input while lead lookups stay masked", async () => {
  const destination = "+" + digits;
  async function send(input, response) {
    return new Promise(resolve => {
      const res = { json: resolve };
      protectStaffContacts(async () => hidden)({
        principal: { id: old, adminRole: "manager" }, method: "POST", originalUrl: "/api/crm/browser-dial", body: input,
      }, res, () => res.json(response));
    });
  }
  assert.equal((await send({ phone: destination }, { phone: destination })).phone, destination);
  assert.equal((await send({ leadId: userId }, { phone: destination })).phone, "••••••");
  assert.equal((await send({ phone: "+12025550173" }, { phone: destination })).phone, "••••••");
  assert.equal((await send({ phone: destination }, { phone: destination, email })).phone, "••••••");
});

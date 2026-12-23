const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const Lead = require("../models/CrmLead");
const { BATCH, exportIndiaLeads } = require("../services/crmIndiaExport.service");

const lead = (n, extra = {}) => ({ leadId: "L" + n, phone: "+91" + (9000000000 + n), name: "Demo", source: "Fixture", status: "new", ...extra });

function mockLeads(t, all) {
  const inRange = ({ phone }) => all.filter(item =>
    (phone.$gt ? item.phone > phone.$gt : item.phone >= phone.$gte) && item.phone < phone.$lt);
  const count = t.mock.method(Lead, "countDocuments", async filter => inRange(filter).length);
  t.mock.method(Lead, "find", filter => {
    let limit;
    const query = {
      sort: order => { assert.deepEqual(order, { phone: 1 }); return query; },
      limit: value => { limit = value; return query; },
      select: () => query,
      lean: async () => inRange(filter).sort((a, b) => (a.phone < b.phone ? -1 : 1)).slice(0, limit),
    };
    return query;
  });
  return count;
}

test("pages through every +91 lead exactly once and leaves other countries out", async t => {
  const india = Array.from({ length: BATCH + 3 }, (_, n) => lead(n));
  const count = mockLeads(t, [...india, { ...lead(1), phone: "+94771234567" }, { ...lead(2), phone: "+9000000000" }]);
  const first = await exportIndiaLeads();
  assert.equal(first.total, india.length);
  assert.equal(first.rows.length, BATCH);
  const second = await exportIndiaLeads(first.next);
  assert.equal(second.next, null);
  assert.equal("total" in second, false);
  assert.equal(count.mock.callCount(), 1);
  assert.deepEqual([...first.rows, ...second.rows].map(item => item.phone), india.map(item => item.phone));
});

test("an exactly full last page ends the export", async t => {
  mockLeads(t, Array.from({ length: BATCH }, (_, n) => lead(n)));
  assert.equal((await exportIndiaLeads()).next, null);
});

test("no Indian leads gives an empty export", async t => {
  mockLeads(t, []);
  assert.deepEqual(await exportIndiaLeads(), { rows: [], next: null, total: 0 });
});

test("holds opted-out, registered, opened and malformed numbers apart", async t => {
  mockLeads(t, [
    lead(1),
    lead(2, { lastOutcome: "do_not_call", accountOpened: true }),
    lead(3, { accountOpened: true }),
    lead(4, { registeredAt: new Date() }),
    lead(5, { clientId: "64a18b33dd4fb15a2b01c001" }),
    lead(6, { phone: "+9190000000061" }),
    lead(7, { lastOutcome: "busy", contactName: "Corrected", lastNote: "Call later" }),
  ]);
  const byId = new Map((await exportIndiaLeads()).rows.map(item => [item.leadId, item]));
  assert.deepEqual(["L1", "L2", "L3", "L4", "L5", "L6", "L7"].map(id => byId.get(id).hold),
    ["", "Do not call back", "Account opened", "Registered client", "Registered client", "Not a 10-digit Indian number", ""]);
  assert.equal(byId.get("L7").name, "Corrected");
  assert.equal(byId.get("L7").note, "Call later");
});

test("rejects cursors that are not Indian phone numbers", async t => {
  t.mock.method(Lead, "find", () => assert.fail("An invalid cursor reached the database"));
  for (const cursor of ["", "+94771234567", "91900", { $gt: "" }, null, 5]) {
    await assert.rejects(exportIndiaLeads(cursor), error => error.status === 400);
  }
});

test("the export route is owner-only and is audited", async t => {
  const route = require("../routes/crmRoutes").stack.find(layer => layer.route?.path === "/india-export").route;
  assert.equal(route.methods.post, true);
  assert.equal(route.methods.get, undefined);
  mockLeads(t, [lead(1)]);
  const app = express();
  const principals = {
    owner: { id: "1", isAdmin: true, adminRole: "owner", permissions: [] },
    manager: { id: "2", isAdmin: true, adminRole: "manager", permissions: ["crm", "crm_lead_data"] },
  };
  let audited;
  app.use(express.json(), (req, res, next) => {
    req.principal = principals[req.get("x-role")];
    res.on("finish", () => { audited = req.auditEvent; });
    next();
  });
  app.post("/india-export", ...route.stack.map(layer => layer.handle));
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const call = role => fetch("http://127.0.0.1:" + server.address().port + "/india-export",
    { method: "POST", headers: { "Content-Type": "application/json", "x-role": role }, body: "{}" });
  assert.equal((await call("manager")).status, 403);
  const allowed = await call("owner");
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("cache-control"), "no-store");
  assert.equal((await allowed.json()).rows.length, 1);
  assert.equal(audited, "crm:india-leads-exported");
});

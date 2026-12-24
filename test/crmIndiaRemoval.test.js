const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { default: sift } = require("sift");
const Lead = require("../models/CrmLead");
const Removed = require("../models/CrmRemovedLead");
const { exportIndiaLeads } = require("../services/crmIndiaExport.service");
const { BATCH, COPIED_AT, removeIndiaLeads, restoreIndiaLeads } = require("../services/crmIndiaRemoval.service");
const { SRI_LANKA } = require("../services/crmDeskScope");

const before = new Date(+COPIED_AT - 86400000), since = new Date(+COPIED_AT + 60000);
let serial = 0;
const idAt = date => new mongoose.Types.ObjectId((date / 1000).toString(16).padStart(8, "0") + (++serial).toString(16).padStart(16, "0"));
const lead = (n, extra = {}, added = before) => ({ _id: idAt(added), leadId: "L" + n, phone: "+91" + (9000000000 + n), name: "Demo",
  assignedTo: null, clientId: null, accountOpened: false, status: "new", createdAt: added, ...extra });

// A stand-in for the two collections and their transaction: nothing is kept unless the whole page succeeds.
function database(t, leads, removed = []) {
  const state = { leads, removed };
  const collection = key => ({
    createIndex: async (keys, options) => { state.indexes = [...(state.indexes || []), [keys, options.unique]]; },
    find: filter => {
      let rows = state[key].filter(sift(filter));
      const cursor = {
        sort: order => { assert.deepEqual(order, { phone: 1 }); rows.sort((a, b) => (a.phone < b.phone ? -1 : 1)); return cursor; },
        limit: count => { rows = rows.slice(0, count); return cursor; },
        toArray: async () => rows,
      };
      return cursor;
    },
    insertMany: async docs => { state[key] = [...state[key], ...docs]; },
    deleteMany: async filter => {
      const rows = state[key].filter(row => !sift(filter)(row));
      const deletedCount = state[key].length - rows.length - (state.lose || 0);
      state[key] = rows;
      return { deletedCount };
    },
  });
  const real = [Lead.collection, Removed.collection];
  [Lead.collection, Removed.collection] = [collection("leads"), collection("removed")];
  t.after(() => { [Lead.collection, Removed.collection] = real; });
  // As on the server: the app defines its models before it connects, and init() keeps that failure.
  t.mock.method(Removed, "init", async () => { throw new TypeError("Not connected when the model was defined"); });
  t.mock.method(mongoose.connection, "transaction", async work => {
    const saved = { ...state };
    try { return await work({}); } catch (error) { Object.assign(state, saved); throw error; }
  });
  return state;
}

test("removes only leads that were sent to Mondus and have not been worked since", async t => {
  const stay = [
    lead(1, { lastOutcome: "do_not_call" }), lead(2, { accountOpened: true }), lead(3, { clientId: idAt(before) }),
    lead(4, { registrationUserId: idAt(before) }), lead(5, { registeredAt: before }), lead(6, { phone: "+9190000000061" }),
    lead(7, { phone: "+94771234567" }), lead(8, { phone: "+9000000000" }), lead(9, { crmDesk: SRI_LANKA }),
    lead(10, {}, since), lead(11, { lastOutcome: "busy", lastOutcomeAt: since }), lead(12, { reminderSetAt: since }),
    lead(13, { dialRequest: { state: "pending", startedAt: since } }),
  ];
  const go = [lead(20), lead(21, { lastOutcome: "busy", lastOutcomeAt: before, hidden: ["kept"] }), lead(22, { status: "closed" })];
  const state = database(t, [...stay, ...go]);
  assert.deepEqual(await removeIndiaLeads({ confirm: "REMOVE" }), { moved: 3, next: null });
  assert.deepEqual(state.leads, stay);
  assert.deepEqual(state.removed, go);
  assert.deepEqual(state.indexes, [[{ phone: 1 }, true]]);

  // Whatever leaves must be something the export marks as sent.
  t.mock.method(Lead, "countDocuments", async () => go.length);
  t.mock.method(Lead, "find", () => { const q = { sort: () => q, limit: () => q, select: () => q, lean: async () => go }; return q; });
  assert.deepEqual((await exportIndiaLeads()).rows.map(row => row.hold), ["", "", ""]);
});

test("pages on without skipping or repeating a lead", async t => {
  const state = database(t, Array.from({ length: BATCH + 2 }, (_, n) => lead(n)));
  const first = await removeIndiaLeads({ confirm: "REMOVE" });
  assert.equal(first.moved, BATCH);
  assert.deepEqual(await removeIndiaLeads({ confirm: "REMOVE", after: first.next }), { moved: 2, next: null });
  assert.equal(state.leads.length, 0);
  assert.equal(new Set(state.removed.map(row => row.phone)).size, BATCH + 2);
});

test("a page that cannot finish changes nothing", async t => {
  const leads = [lead(1), lead(2)];
  const state = database(t, leads);
  state.lose = 1;
  await assert.rejects(removeIndiaLeads({ confirm: "REMOVE" }), error => error.status === 409);
  assert.deepEqual([state.leads, state.removed], [leads, []]);
});

test("restore puts the same leads back and never replaces a number that returned", async t => {
  const removed = [lead(1, { hidden: ["kept"] }), lead(2)];
  const returned = lead(3, { phone: removed[1].phone });
  const state = database(t, [returned], removed);
  assert.deepEqual(await restoreIndiaLeads({ confirm: "RESTORE" }), { moved: 1, next: null });
  assert.deepEqual(state.leads, [returned, removed[0]]);
  assert.deepEqual(state.removed, [removed[1]]);
});

test("needs the typed word and a valid cursor before touching the database", async t => {
  t.mock.method(mongoose.connection, "transaction", () => assert.fail("An unconfirmed request reached the database"));
  for (const body of [undefined, {}, { confirm: "remove" }, { confirm: "RESTORE" }, { confirm: "REMOVE", after: "+94771234567" },
    { confirm: "REMOVE", after: { $gt: "" } }]) await assert.rejects(removeIndiaLeads(body), error => error.status === 400);
  await assert.rejects(restoreIndiaLeads({ confirm: "REMOVE" }), error => error.status === 400);
});

test("removed leads still give calls their number, so past counts and call pay hold", async t => {
  const Call = require("../models/CrmCall");
  let pipeline;
  t.mock.method(Call, "aggregate", async stages => { pipeline = stages; return []; });
  await require("../services/crmConnected.service").confirmedCounts(before, since);
  const lookup = pipeline.find(stage => stage.$lookup?.from === Removed.collection.name).$lookup;
  assert.deepEqual([lookup.localField, lookup.foreignField], ["lead", "_id"]);
  assert.deepEqual(pipeline.find(stage => stage.$project).$project.phone.$ifNull,
    ["$customerPhone", { $arrayElemAt: ["$leadRow.phone", 0] }, { $arrayElemAt: ["$" + lookup.as + ".phone", 0] }, ""]);
});

test("the routes are owner-only and audited", async t => {
  database(t, [lead(1)]);
  t.mock.method(Lead, "countDocuments", async () => 1);
  t.mock.method(Removed, "estimatedDocumentCount", async () => 0);
  Lead.collection.aggregate = () => ({ toArray: async () => [{ leads: 1, assigned: 0, callbacks: 0 }] });
  const app = express();
  const principals = {
    owner: { id: "1", isAdmin: true, adminRole: "owner", permissions: [] },
    manager: { id: "2", isAdmin: true, adminRole: "manager", permissions: ["crm", "crm_lead_data"] },
  };
  let audited;
  app.use(express.json(), (req, res, next) => {
    req.principal = principals[req.get("x-role")];
    res.on("finish", () => { audited = [req.auditEvent, req.auditDetails]; });
    next();
  });
  const layers = require("../routes/crmRoutes").stack.filter(layer => layer.route?.path.startsWith("/india-removal"));
  assert.equal(layers.length, 3);
  for (const { route } of layers) app[Object.keys(route.methods)[0]](route.path, ...route.stack.map(layer => layer.handle));
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const call = (role, method, path, body) => fetch("http://127.0.0.1:" + server.address().port + path,
    { method, headers: { "Content-Type": "application/json", "x-role": role }, ...(body && { body: JSON.stringify(body) }) });
  assert.equal((await call("manager", "GET", "/india-removal")).status, 403);
  assert.equal((await call("manager", "POST", "/india-removal", { confirm: "REMOVE" })).status, 403);
  assert.equal((await call("manager", "POST", "/india-removal/restore", { confirm: "RESTORE" })).status, 403);
  assert.deepEqual(await (await call("owner", "GET", "/india-removal")).json(),
    { total: 1, leads: 1, kept: 0, assigned: 0, callbacks: 0, removed: 0 });
  assert.deepEqual(await (await call("owner", "POST", "/india-removal", { confirm: "REMOVE" })).json(), { moved: 1, next: null });
  assert.deepEqual(audited, ["crm:india-leads-removed", { leads: 1 }]);
  assert.deepEqual(await (await call("owner", "POST", "/india-removal/restore", { confirm: "RESTORE" })).json(), { moved: 1, next: null });
  assert.deepEqual(audited, ["crm:india-leads-restored", { leads: 1 }]);
});

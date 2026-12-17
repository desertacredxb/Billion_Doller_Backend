const assert = require("node:assert/strict");
const test = require("node:test");
const Shift = require("../models/CrmShift");
const { recordExpiry } = require("../services/crmAttendance.service");

test("a delayed attendance renewal merges newer activity and retries safely for the same shift", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  let rejectFirst;
  t.mock.method(Shift, "updateOne", (filter, update, options) => {
    calls.push({ filter, update, options });
    if (calls.length === 1) return new Promise((_resolve, reject) => { rejectFirst = reject; });
    return Promise.resolve({ matchedCount: 1 });
  });
  const first = new Date(Date.now() + 60_000);
  const latest = new Date(+first + 10_000);
  recordExpiry("staff", 2, first);
  recordExpiry("staff", 2, latest);
  recordExpiry("staff", 2, first);
  assert.equal(calls.length, 1);
  rejectFirst(Object.assign(new Error("Database unavailable"), { name: "MongoServerSelectionError" }));
  await new Promise(setImmediate);
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].filter, { _id: "staff:2", reason: "expiry" });
  assert.deepEqual(calls[1].update, { $max: { end: latest } });
  assert.equal(calls[1].options.upsert, undefined);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { prepare } = require("../services/mondusImport");
const base = { type: "Lead", number: "no number", name: "Demo", sourceId: "0001", platform: "—", source: "Csv Campaign A", joined: "12/8/2026", occurrence: 1 };
test("original records retain raw source fields and duplicate occurrences across retries", () => {
  const first = prepare(base);
  assert.equal(first.source, base.source);
  assert.equal(first.sourceId, "0001");
  assert.equal(first.phoneStatus, "missing");
  assert.equal(first._id, prepare({ ...base })._id);
  assert.notEqual(first._id, prepare({ ...base, occurrence: 2 })._id);
  assert.notEqual(first._id, prepare({ ...base, type: "Client" })._id);
  assert.equal(prepare({ ...base, number: "+1 202-555-0101" }).phone, "+12025550101");
  assert.equal(prepare({ ...base, number: "bad" }).phoneStatus, "invalid");
  assert.throws(() => prepare({ ...base, type: "Everything" }), /Unknown/);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const connectDB = require("../config/db");
const { retryDatabaseStartup, isDatabaseUnavailable } = connectDB;

test("startup waits for a MongoDB primary with a capped retry delay", async () => {
  const delays = [];
  const warnings = [];
  let attempts = 0;
  await retryDatabaseStartup(async () => {
    attempts += 1;
    if (attempts <= 7) throw Object.assign(new Error("private connection detail"), { name: "MongooseServerSelectionError" });
  }, { wait: async delay => delays.push(delay), logger: { warn: message => warnings.push(message) } });
  assert.equal(attempts, 8);
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.doesNotMatch(warnings.join(" "), /private connection detail/);
});

test("permanent startup errors stop and stepped-down primaries are recognized as temporary", async () => {
  const error = Object.assign(new Error("Invalid database configuration"), { name: "MongoParseError" });
  await assert.rejects(retryDatabaseStartup(() => { throw error; }, {
    wait: async () => assert.fail("permanent configuration errors must not retry"),
  }), error);
  assert.equal(isDatabaseUnavailable({ name: "MongoServerError", codeName: "NotWritablePrimary" }), true);
  assert.equal(isDatabaseUnavailable({ name: "MongoOperationTimeoutError" }), true);
  assert.equal(isDatabaseUnavailable({ name: "MongoServerError", codeName: "AuthenticationFailed" }), false);
});

test("a startup retry checks the existing client's primary instead of replacing its database handles", async t => {
  const previous = mongoose.connection.db;
  t.after(() => { mongoose.connection.db = previous; });
  t.mock.method(mongoose, "connect", async () => assert.fail("startup retry replaced the connected client"));
  t.mock.method(console, "log", () => {});
  let checks = 0;
  mongoose.connection.db = { async command(doc, options) {
    assert.deepEqual(doc, { ping: 1 });
    assert.equal(options.readPreference, "primary");
    checks++;
  } };
  await connectDB();
  assert.equal(checks, 1);
});

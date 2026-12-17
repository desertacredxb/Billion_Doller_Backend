const mongoose = require("mongoose");
const { setTimeout: sleep } = require("node:timers/promises");
require("dotenv").config();

mongoose.set("bufferCommands", false); // 🚀 prevents 10s buffering

const connectionErrors = new Set([
  "MongooseServerSelectionError", "MongoServerSelectionError", "MongoNetworkError",
  "MongoNetworkTimeoutError", "MongoNotConnectedError", "MongoTopologyClosedError", "MongoWaitQueueTimeoutError", "MongoOperationTimeoutError",
]);
const primaryUnavailable = new Set(["NotWritablePrimary", "PrimarySteppedDown", "ShutdownInProgress", "WriteConcernFailed", "WriteConcernTimeout"]);

function isDatabaseUnavailable(error) {
  return connectionErrors.has(error?.name) || primaryUnavailable.has(error?.codeName);
}

async function retryDatabaseStartup(startup, { wait = sleep, logger = console } = {}) {
  let delay = 1000;
  for (;;) {
    try {
      await startup();
      return;
    } catch (error) {
      if (!isDatabaseUnavailable(error)) throw error;
      // Allow time for a primary election without restarting the process or hammering Atlas.
      logger.warn("MongoDB temporarily unavailable during startup. Retrying in " + delay + " ms.");
      await wait(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

async function connectDB() {
  // Reuse the driver after a startup preflight fails. It can find the new primary
  // while keeping existing model and session handles tied to the same client.
  const db = mongoose.connection.db;
  if (db) {
    const signal = AbortSignal.timeout(8000);
    try { await db.command({ ping: 1 }, { readPreference: "primary", signal }); }
    catch (error) {
      if (signal.aborted && error === signal.reason) {
        throw new mongoose.mongo.MongoNetworkTimeoutError("MongoDB readiness check timed out");
      }
      throw error;
    }
  } else {
    await mongoose.connect(`${process.env.MONGO_URI}/${process.env.DB}`, { serverSelectionTimeoutMS: 5000 });
  }
  console.log("✅ MongoDB Connected");
}

module.exports = connectDB;
module.exports.retryDatabaseStartup = retryDatabaseStartup;
module.exports.isDatabaseUnavailable = isDatabaseUnavailable;

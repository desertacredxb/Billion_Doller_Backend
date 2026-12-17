const mongoose = require("mongoose");
const { setTimeout: sleep } = require("node:timers/promises");
require("dotenv").config();

mongoose.set("bufferCommands", false); // 🚀 prevents 10s buffering

const connectionErrors = new Set([
  "MongooseServerSelectionError", "MongoServerSelectionError", "MongoNetworkError",
  "MongoNetworkTimeoutError", "MongoNotConnectedError", "MongoTopologyClosedError", "MongoWaitQueueTimeoutError",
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
  await mongoose.connect(`${process.env.MONGO_URI}/${process.env.DB}`, { serverSelectionTimeoutMS: 5000 });
  console.log("✅ MongoDB Connected");
}

module.exports = connectDB;
module.exports.retryDatabaseStartup = retryDatabaseStartup;
module.exports.isDatabaseUnavailable = isDatabaseUnavailable;

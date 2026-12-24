const mongoose = require("mongoose");
const Lead = require("../models/CrmLead");
const Removed = require("../models/CrmRemovedLead");
const { CrmError, ensureCrmIndexes } = require("./crm.service");
const { INDIA, assertIndiaCursor } = require("./crmIndiaExport.service");
const { mainDesk } = require("./crmDeskScope");

const BATCH = 1000;
// The copy to Mondus was read after this moment. Anything added or worked since is not in that copy, so it stays.
const COPIED_AT = new Date("2026-12-23T09:30:00Z");
const notSince = { $not: { $gte: COPIED_AT } };
// The same rules as holdReason in the export: only leads that were sent to Mondus may leave.
const REMOVABLE = {
  ...mainDesk,
  _id: { $lt: mongoose.Types.ObjectId.createFromTime(COPIED_AT / 1000) },
  lastOutcome: { $ne: "do_not_call" },
  accountOpened: { $ne: true },
  clientId: null, registrationUserId: null, registeredAt: null,
  lastOutcomeAt: notSince, reminderSetAt: notSince, "dialRequest.startedAt": notSince,
};
const VALID_PHONE = { $regex: /^\+91\d{10}$/ };
const removable = after => ({ ...REMOVABLE, phone: { ...(after ? { $gt: after, $lt: INDIA.$lt } : INDIA), ...VALID_PHONE } });

async function removalSummary(now = new Date()) {
  const [total, removed, [counts]] = await Promise.all([
    Lead.countDocuments({ phone: INDIA }),
    Removed.estimatedDocumentCount(),
    Lead.collection.aggregate([
      { $match: removable() },
      { $group: { _id: null, leads: { $sum: 1 },
        assigned: { $sum: { $cond: [{ $gt: ["$assignedTo", null] }, 1, 0] } },
        callbacks: { $sum: { $cond: [{ $gte: ["$followUpAt", now] }, 1, 0] } } } },
    ]).toArray(),
  ]);
  const { leads = 0, assigned = 0, callbacks = 0 } = counts || {};
  return { total, leads, kept: total - leads, assigned, callbacks, removed };
}

// Moves one page between the two collections. Both writes commit together, so a lead is always in exactly one.
async function movePage(from, to, filter, skip) {
  return mongoose.connection.transaction(async session => {
    // The native collections keep every stored field, including those the schema hides or no longer names.
    const page = await from.collection.find(filter, { session }).sort({ phone: 1 }).limit(BATCH).toArray();
    const next = page.length === BATCH ? page.at(-1).phone : null;
    const taken = skip && page.length ? await skip(page, session) : new Set();
    const docs = page.filter(doc => !taken.has(doc.phone));
    if (docs.length) {
      await to.collection.insertMany(docs, { session });
      const { deletedCount } = await from.collection.deleteMany({ _id: { $in: docs.map(doc => doc._id) } }, { session });
      if (deletedCount !== docs.length) throw new CrmError(409, "The leads changed while they were being moved. Try again.");
    }
    return { moved: docs.length, next };
  });
}

function assertRequest(body, word) {
  if (body?.confirm !== word) throw new CrmError(400, "Type " + word + " to confirm.");
  assertIndiaCursor(body.after);
}

async function removeIndiaLeads(body) {
  assertRequest(body, "REMOVE");
  // Creates the collection and its unique phone index before the first copy; neither belongs inside the transaction.
  await ensureCrmIndexes(Removed);
  return movePage(Lead, Removed, removable(body.after));
}

async function restoreIndiaLeads(body) {
  assertRequest(body, "RESTORE");
  // A number that came back on its own (a new registration, say) keeps its current lead.
  return movePage(Removed, Lead, { phone: body.after ? { $gt: body.after, $lt: INDIA.$lt } : INDIA }, async (page, session) =>
    new Set((await Lead.collection.find({ phone: { $in: page.map(doc => doc.phone) } }, { session, projection: { phone: 1 } }).toArray())
      .map(lead => lead.phone)));
}

module.exports = { BATCH, COPIED_AT, removalSummary, removeIndiaLeads, restoreIndiaLeads };

const Call = require("../models/CrmCall");
const Lead = require("../models/CrmLead");
const RemovedLead = require("../models/CrmRemovedLead");
const { SRI_LANKA } = require("./crmDeskScope");
const target = 90;
const minimumTalkSeconds = 40;
async function confirmedCounts(start, end, ids, accountAliases = [], desk) {
  // Resolve reporting aliases before grouping by phone so overlapping pickups count once.
  const agent = accountAliases.length ? { $switch: {
    branches: accountAliases.map(({ previous, current }) => ({
      case: { $eq: ["$agent", previous] }, then: current,
    })),
    default: "$agent",
  } } : "$agent";
  const range = { $gte: start, $lt: end };
  const kinds = desk === SRI_LANKA ? ["voiger"] : ["hashmi", "indiavoice"];
  return Call.aggregate([
      { $match: { ...(ids ? { agent: { $in: ids } } : {}), kind: { $in: kinds }, connected: true, $or: [
        { customerAnsweredAt: range }, { customerAnsweredAt: null, occurredAt: range },
      ] } },
      { $lookup: { from: Lead.collection.name, localField: "lead", foreignField: "_id", as: "leadRow", pipeline: [{ $project: { phone: 1 } }] } },
      // Leads moved to Mondus still count under their own number, here and in call pay.
      { $lookup: { from: RemovedLead.collection.name, localField: "lead", foreignField: "_id", as: "removedRow", pipeline: [{ $project: { phone: 1 } }] } },
      { $project: {
        agent,
        day: { $dateToString: { date: { $ifNull: ["$customerAnsweredAt", "$occurredAt"] }, timezone: "Asia/Dubai", format: "%Y-%m-%d" } },
        phone: { $ifNull: ["$customerPhone", { $arrayElemAt: ["$leadRow.phone", 0] }, { $arrayElemAt: ["$removedRow.phone", 0] }, ""] },
        meetsTalkMinimum: { $and: [{ $isNumber: "$talkSeconds" }, { $gte: ["$talkSeconds", minimumTalkSeconds] }] },
      } },
      { $group: { _id: { agent: "$agent", day: "$day", phone: "$phone" }, calls: { $sum: 1 },
        meetsTalkMinimum: { $max: "$meetsTalkMinimum" } } },
      { $set: { known: { $regexMatch: { input: "$_id.phone", regex: "^\\+[1-9][0-9]{6,14}$" } } } },
      { $group: { _id: { agent: "$_id.agent", day: "$_id.day" }, unique: { $sum: { $cond: ["$known", 1, 0] } },
        targetUnique: { $sum: { $cond: [{ $and: ["$known", "$meetsTalkMinimum"] }, 1, 0] } },
        repeats: { $sum: { $cond: ["$known", { $subtract: ["$calls", 1] }, 0] } },
        unresolved: { $sum: { $cond: ["$known", 0, "$calls"] } } } },
    ]);
}
module.exports = { confirmedCounts, target };

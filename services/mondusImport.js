const mongoose = require("mongoose");
const { createHash } = require("node:crypto");
const { CrmError, importLeads } = require("./crm.service");
const { normalizePhone } = require("../utils/registrationIdentity");

const categories = new Map([
  ["lead", "Leads"], ["leads", "Leads"], ["client", "Clients"], ["clients", "Clients"],
  ["broker", "Brokers"], ["brokers", "Brokers"], ["brokerlead", "Broker Leads"],
  ["brokerleads", "Broker Leads"], ["subbroker", "Sub Brokers"], ["subbrokers", "Sub Brokers"],
]);
const fields = ["type", "name", "number", "sourceId", "platform", "source", "joined"];
const schema = new mongoose.Schema({
  _id: String, type: String, name: String, number: String, sourceId: String, platform: String,
  source: String, joined: String, extra: [{ _id: false, label: String, value: String }], category: String, phone: String, phoneStatus: String, occurrence: Number,
}, { versionKey: false });
const Original = mongoose.model("MondusOriginal", schema);

function prepare(row) {
  if (!row || !Number.isSafeInteger(row.occurrence) || row.occurrence < 1 ||
      fields.some(field => typeof row[field] !== "string" || row[field].length > 4096)) {
    throw new CrmError(400, "Invalid original record. Check its fields and occurrence.");
  }
  const category = categories.get(row.type.trim().toLowerCase().replace(/[\s_-]/g, ""));
  if (!category) throw new CrmError(400, "Unknown Mondus record type: " + row.type.slice(0, 40));
  const extra = row.extra ?? [];
  if (!Array.isArray(extra) || extra.length > 100 || extra.some(item =>
    !item || typeof item.label !== "string" || !item.label || item.label.length > 150 ||
    typeof item.value !== "string" || item.value.length > 4096)) throw new CrmError(400, "Invalid additional export columns.");
  const values = [...fields.map(field => row[field]), extra.map(item => [item.label, item.value])];
  const _id = createHash("sha256").update(JSON.stringify([...values, row.occurrence])).digest("hex");
  const phone = normalizePhone(row.number);
  const missing = /^(?:|[-–—]|n\/?a|no number|null)$/i.test(row.number.trim());
  return { ...Object.fromEntries(fields.map(field => [field, row[field]])), category, phone, extra,
    phoneStatus: phone ? "valid" : missing ? "missing" : "invalid", occurrence: row.occurrence, _id };
}

async function saveRows(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new CrmError(400, "Send 1–100 original records per batch.");
  const records = rows.map(prepare);
  if (new Set(records.map(row => row._id)).size !== records.length) throw new CrmError(400, "Repeated row key in this batch.");
  const leads = records.filter(row => row.phone).map(row => ({
    phone: row.phone, name: row.name, source: row.source, note: row.category + (row.platform ? " · " + row.platform : ""),
  }));
  // Replay both steps on retry. Lead upserts preserve existing ownership, status and call history.
  const result = leads.length ? await importLeads(leads, true, { preserveSource: true }) : { imported: 0, rejected: [] };
  if (result.rejected.length) throw new CrmError(422, "The Data Bank rejected a normalized phone. This batch can be retried.");
  const ops = records.map(row => ({ updateOne: { filter: { _id: row._id }, update: { $setOnInsert: row }, upsert: true } }));
  try {
    await Original.bulkWrite(ops, { ordered: false });
  } catch (error) {
    if (!error.writeErrors?.length || error.writeErrors.some(item => item.code !== 11000)) throw error;
  }
  const saved = await Original.countDocuments({ _id: { $in: records.map(row => row._id) } });
  if (saved !== records.length) throw new CrmError(503, "Incomplete batch. Retry the same rows.");
  return { saved, newLeads: result.imported };
}

async function report(after, category) {
  if (after && (typeof after !== "string" || !/^[0-9a-f]{64}$/.test(after))) throw new CrmError(400, "Invalid page cursor.");
  if (category && !Array.from(categories.values()).includes(category)) throw new CrmError(400, "Invalid category.");
  const filter = { ...(after ? { _id: { $gt: after } } : {}), ...(category ? { category } : {}) };
  const [totals, items] = await Promise.all([
    Original.aggregate([{ $group: { _id: { category: "$category", phone: "$phoneStatus" }, count: { $sum: 1 } } }]),
    Original.find(filter).sort({ _id: 1 }).limit(51).select("category name number sourceId platform source joined").lean(),
  ]);
  const records = items.slice(0, 50);
  return { totals, records, next: items.length > records.length ? records.at(-1)._id : null };
}

module.exports = { prepare, saveRows, report };

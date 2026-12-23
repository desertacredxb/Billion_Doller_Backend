const mongoose = require("mongoose");

// Leads taken off the CRM after their copy reached Mondus. Each document is the original lead, unchanged,
// so call reports can still read its number and the lead can be put back.
const schema = new mongoose.Schema({
  phone: { type: String, required: true, unique: true },
}, { strict: false, versionKey: false });

module.exports = mongoose.model("CrmRemovedLead", schema);

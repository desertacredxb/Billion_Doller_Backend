const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  agent: { type: mongoose.Schema.Types.ObjectId, ref: "AdminAccount", required: true },
  lead: { type: mongoose.Schema.Types.ObjectId, ref: "CrmLead", required: true },
  voigerAgent: { type: String, required: true },
  phone: { type: String, required: true, maxlength: 16 },
  requestedAt: { type: Date, required: true },
  nextCheckAt: { type: Date, required: true, index: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

module.exports = mongoose.model("CrmVoigerAttempt", schema);

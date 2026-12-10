const mongoose = require("mongoose");
const { countryDeskIds } = require("../services/crmDeskScope");

module.exports = mongoose.model("CrmDistribution", new mongoose.Schema({
  _id: String,
  owner: { type: mongoose.Schema.Types.ObjectId, required: true },
  crmDesk: { type: String, enum: countryDeskIds },
  source: String,
  quantity: Number,
  agents: [mongoose.Schema.Types.ObjectId],
  assigned: Number,
  counts: [Number],
}, { timestamps: true }));

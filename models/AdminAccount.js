const mongoose = require("mongoose");
const { countryDeskIds } = require("../services/crmDeskScope");
const { PERMISSIONS } = require("../services/adminPolicy");

const schema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  fullName: { type: String, trim: true, maxlength: 100 },
  role: { type: String, enum: ["owner", "manager"], default: "manager" },
  enabled: { type: Boolean, default: true },
  permissions: [{ type: String, enum: PERMISSIONS }],
  crmDesk: { type: String, enum: countryDeskIds },
  crmCallingMemberships: {
    type: [{ _id: false, desk: { type: String, enum: ["india", ...countryDeskIds], required: true },
      from: { type: String, required: true }, until: String }],
    default: undefined,
  },
  crmTargets: {
    dailyCalls: { type: Number, min: 1 },
    joiningDate: String,
    sales: {
      metric: { type: String, enum: ["ftd", "usd"] },
      monthlyTarget: { type: Number, min: 1 },
    },
  },
  crmIbId: { type: mongoose.Schema.Types.ObjectId, ref: "IB", unique: true, sparse: true },
  crmIbWallet: { type: mongoose.Schema.Types.ObjectId, ref: "IB" },
  crmIndiaVoiceExtension: { type: String, maxlength: 17 },
  crmHashmiAgentId: { type: String, trim: true, unique: true, sparse: true },
  crmIndiaVoiceSipUser: { type: String, unique: true, sparse: true, maxlength: 80 },
  crmIndiaVoiceDeskphone: { type: String, unique: true, sparse: true },
  crmIndiaVoiceAgentNumber: { type: String, unique: true, sparse: true },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: "AdminAccount" },
  disabledAt: Date,
  archivedAt: Date,
  lastLoginAt: Date,
  passwordHash: { type: String, select: false },
  crmContactRevision: { type: Number, default: 0 },
  authVersion: { type: Number, default: 0 },
  challengeId: { type: String, select: false },
  otpHash: { type: String, select: false },
  otpExpiresAt: { type: Date, select: false },
  otpAttempts: { type: Number, default: 0, select: false },
  resetPassword: { type: Boolean, default: false, select: false },
}, { timestamps: true });

module.exports = mongoose.model("AdminAccount", schema);

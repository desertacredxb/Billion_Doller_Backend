const AdminAccount = require("../models/AdminAccount");
const { delegatedCallerFilter, ownerEmails, roleFor, normalizeEmail, PERMISSIONS } = require("../services/adminPolicy");
const { dubaiDay } = require("../services/crm.service");
const { clearCallingReports } = require("../services/crmCallingPeriod.service");
const { callingMembershipChange } = require("../services/crmTargetRoster");
const { clearSalesReports } = require("../services/crmSalesTargets.service");

function validateManager(body, partial = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Enter the manager details.");
  const value = {};
  if (!partial || Object.hasOwn(body, "fullName")) {
    if (typeof body.fullName !== "string" || body.fullName.trim().length < 2 || body.fullName.trim().length > 100) throw new Error("Enter the manager's name (2–100 characters).");
    value.fullName = body.fullName.trim();
  }
  if (!partial) {
    value.email = normalizeEmail(body.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email) || value.email.length > 254) throw new Error("Enter the manager's email address.");
    if (ownerEmails().includes(value.email)) throw new Error("This address belongs to an owner. Choose the manager's own email.");
  }
  if (!partial || Object.hasOwn(body, "permissions")) {
    if (!Array.isArray(body.permissions) || !body.permissions.length || body.permissions.some(permission => !PERMISSIONS.includes(permission))) throw new Error("Select at least one supported permission.");
    value.permissions = [...new Set(body.permissions)];
  }
  if (Object.hasOwn(body, "enabled")) {
    if (typeof body.enabled !== "boolean") throw new Error("Choose a valid account status.");
    value.enabled = body.enabled;
  }
  if (!Object.keys(value).length) throw new Error("Choose a change to save.");
  return value;
}

function validateCrmTargets(targets, permissions) {
  if (!targets || typeof targets !== "object" || Array.isArray(targets)) throw new Error("Enter the CRM agent's targets.");
  if (!permissions.includes("crm") || permissions.includes("crm_staff")) throw new Error("Set targets on calling agent accounts.");
  const { dailyCalls, joiningDate, sales } = targets;
  if (!Number.isSafeInteger(dailyCalls * 31) || !Number.isInteger(dailyCalls) || dailyCalls < 1) throw new Error("Enter a positive whole-number daily calling target.");
  if (joiningDate !== null && (typeof joiningDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(joiningDate))) throw new Error("Enter a valid joining date.");
  const result = { dailyCalls, joiningDate: joiningDate ? dubaiDay(joiningDate).day : null };
  if (sales !== null && sales !== undefined) {
    if (!result.joiningDate) throw new Error("Enter the joining date for a prorated monthly sales target.");
    if (!["ftd", "usd"].includes(sales.metric) || !Number.isSafeInteger(sales.monthlyTarget * 31) ||
        !Number.isInteger(sales.monthlyTarget) || sales.monthlyTarget < 1) throw new Error("Enter a positive monthly sales target.");
    result.sales = { metric: sales.metric, monthlyTarget: sales.monthlyTarget };
  }
  return result;
}

const serialize = admin => ({ id: String(admin._id), email: admin.email, fullName: admin.fullName || (roleFor(admin) === "owner" ? "BDFX Owner" : "Manager"), role: roleFor(admin) || admin.role,
  enabled: admin.enabled !== false, permissions: roleFor(admin) === "owner" ? PERMISSIONS : admin.permissions || [], setupComplete: !!admin.passwordHash, lastLoginAt: admin.lastLoginAt || null, createdAt: admin.createdAt,
  ...(admin.crmTargets?.dailyCalls && { crmTargets: admin.crmTargets }) });

function createController({ admins = AdminAccount, now = () => new Date() } = {}) {
  return {
    async list(req, res, next) {
      try {
        const page = Math.max(1, Math.min(10000, parseInt(req.query.page, 10) || 1)), limit = 50;
        const delegated = req.principal.adminRole !== "owner";
        const filter = delegated ? delegatedCallerFilter(req.principal) : { $or: [{ email: { $in: ownerEmails() } }, { role: "manager", invitedBy: { $ne: null } }] };
        filter.archivedAt = !delegated && req.query.archived === "true" ? { $type: "date" } : null;
        const [rows, total] = await Promise.all([admins.find(filter).select("+passwordHash").sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), admins.countDocuments(filter)]);
        const data = rows.map(row => {
          if (!delegated) return serialize(row);
          return { ...serialize(row), permissions: ["crm"], canEditAccount: row.permissions.length === 1,
            indiaVoiceDeskphone: row.crmIndiaVoiceDeskphone || "", indiaVoiceExtension: row.crmIndiaVoiceExtension || "",
            indiaVoiceSipUser: row.crmIndiaVoiceSipUser || "", indiaVoiceAgentNumber: row.crmIndiaVoiceAgentNumber || "" };
        });
        res.set("Cache-Control", "no-store").json({ data, permissions: delegated ? ["crm"] : PERMISSIONS, page, pages: Math.ceil(total / limit), total });
      } catch (error) { next(error); }
    },
    async create(req, res, next) {
      try {
        let value;
        try {
          value = validateManager(req.body);
          if (Object.hasOwn(req.body, "crmTargets")) value.crmTargets = validateCrmTargets(req.body.crmTargets, value.permissions);
        } catch (error) { return res.status(400).json({ message: error.message }); }
        if (req.principal.adminRole !== "owner" && (value.permissions.length !== 1 || value.permissions[0] !== "crm")) {
          return res.status(403).json({ message: "You can create CRM agent accounts only." });
        }
        if (await admins.exists({ email: value.email })) return res.status(409).json({ message: "An administrator with this email already exists. Update their access instead." });
        const data = await admins.create({ ...value, enabled: true, role: "manager", invitedBy: req.principal.id });
        clearCallingReports();
        clearSalesReports();
        req.auditEvent = "staff.created";
        req.auditTargetId = String(data._id);
        req.auditDetails = { changedFields: ["email", "fullName", "permissions", "enabled", ...(value.crmTargets ? ["crmTargets"] : [])], permissions: data.permissions, enabled: true };
        res.status(201).json({ data: serialize(data), message: "Manager added. They can open Administrator sign in, verify their own email and set their password. No email has been sent yet." });
      } catch (error) {
        if (error.code === 11000) return res.status(409).json({ message: "This administrator email already exists." });
        next(error);
      }
    },
    async update(req, res, next) {
      try {
        if (!/^[a-f\d]{24}$/i.test(req.params.id || "")) return res.status(404).json({ message: "Manager not found." });
        const delegated = req.principal.adminRole !== "owner";
        const target = { _id: req.params.id, role: "manager" };
        if (delegated) {
          if (!req.body || Object.keys(req.body).some(key => !["enabled", "fullName"].includes(key))) {
            return res.status(403).json({ message: "Only the CRM agent's name and status can be changed." });
          }
          target.$and = [delegatedCallerFilter(req.principal), { permissions: ["crm"] }];
        }
        const existing = await admins.findOne(target).lean();
        if (!existing || existing.role !== "manager" || !existing.invitedBy) return res.status(404).json({ message: "Manager not found." });
        if (ownerEmails().includes(normalizeEmail(existing.email)) || String(existing._id) === req.principal.id) return res.status(400).json({ message: "Owner access cannot be changed from the manager list." });
        if (Object.hasOwn(req.body || {}, "monthlyFtdTarget")) {
          if (delegated) return res.sendStatus(403);
          const { monthlyFtdTarget, previousTarget } = req.body;
          if (Object.keys(req.body).length !== 2 || !Number.isSafeInteger(previousTarget) ||
              !Number.isSafeInteger(monthlyFtdTarget) || monthlyFtdTarget < 1 || !Number.isSafeInteger(monthlyFtdTarget * 31)) {
            return res.status(400).json({ message: "Enter a positive whole-number FTD target." });
          }
          const changed = await admins.findOneAndUpdate({
            ...target, archivedAt: null, permissions: { $all: ["crm"], $nin: ["crm_staff"] },
            "crmTargets.sales.metric": "ftd", "crmTargets.sales.monthlyTarget": previousTarget,
          }, { $set: { "crmTargets.sales.monthlyTarget": monthlyFtdTarget } }, { new: true, runValidators: true });
          if (!changed) return res.status(409).json({ message: "Refresh the staff list and check the current target." });
          clearCallingReports();
          clearSalesReports();
          req.auditEvent = "staff.updated";
          req.auditTargetId = String(changed._id);
          req.auditDetails = { changedFields: ["crmTargets.sales.monthlyTarget"], previousTarget, monthlyFtdTarget };
          return res.json({ message: "Monthly FTD target saved." });
        }
        if (Object.hasOwn(req.body || {}, "archived")) {
          const archive = req.body.archived;
          if (delegated) return res.sendStatus(403);
          if (typeof archive !== "boolean" || Object.keys(req.body).length !== 1) return res.status(400).json({ message: "Choose a single archive action." });
          const changed = await admins.findOneAndUpdate({ ...target, email: existing.email, enabled: false, archivedAt: archive ? null : { $type: "date" } },
            archive ? { $set: { archivedAt: now() } } : { $unset: { archivedAt: 1 } }, { new: true });
          if (!changed) return res.status(409).json({ message: "Refresh the account list. Only disabled accounts can be archived or restored." });
          clearCallingReports();
          clearSalesReports();
          req.auditEvent = archive ? "staff.archived" : "staff.restored";
          req.auditTargetId = String(changed._id);
          return res.json({ message: archive ? "Staff account archived." : "Staff account restored with login disabled." });
        }
        let value;
        try { value = validateManager(req.body, true); } catch (error) { return res.status(400).json({ message: error.message }); }
        if (Object.hasOwn(req.body, "email") || Object.hasOwn(req.body, "role")) return res.status(400).json({ message: "A manager's email and owner role cannot be changed here. Disable the old manager and add a new email if needed." });
        const update = { $set: value, $inc: { authVersion: 1 }, $unset: { challengeId: 1, otpHash: 1, otpExpiresAt: 1, resetPassword: 1 } };
        const changedAt = now();
        const windows = callingMembershipChange(existing, { ...existing, ...value }, dubaiDay(undefined, changedAt).day);
        if (windows) {
          value.crmCallingMemberships = windows;
          target.authVersion = existing.authVersion ?? { $in: [null, 0] };
          target.crmContactRevision = existing.crmContactRevision ?? { $in: [null, 0] };
        }
        if (value.enabled === false && existing.enabled !== false) update.$set.disabledAt = changedAt;
        else if (value.enabled === true) update.$unset.disabledAt = 1;
        const data = await admins.findOneAndUpdate({ ...target, email: existing.email, archivedAt: null }, update, { new: true, runValidators: true }).select("+passwordHash");
        if (!data) return res.status(404).json({ message: "Manager not found." });
        clearCallingReports();
        clearSalesReports();
        if (existing.permissions?.includes("crm")) {
          const cut = now();
          await require("../models/CrmShift").updateMany({ agent: data._id, version: { $lt: data.authVersion }, end: { $gt: cut } }, { $set: { end: cut, reason: "revoked" } });
        }
        req.auditEvent = value.enabled === false ? "staff.disabled" : "staff.updated";
        req.auditTargetId = String(data._id);
        req.auditDetails = { changedFields: Object.keys(value).filter(key => !["disabledAt", "crmCallingMemberships"].includes(key)), ...(value.permissions ? { permissions: value.permissions } : {}), ...(Object.hasOwn(value, "enabled") ? { enabled: value.enabled } : {}) };
        res.json({ data: serialize(data), message: "Manager access updated. Existing sessions and pending sign-in codes have been invalidated." });
      } catch (error) { next(error); }
    },
  };
}
module.exports = { createController, validateManager, serialize };

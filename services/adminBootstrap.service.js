const crypto = require("node:crypto");
const AdminAccount = require("../models/AdminAccount");
const AuditLog = require("../models/AuditLog");
const { ownerEmails, normalizeEmail, PERMISSIONS } = require("./adminPolicy");
const { SRI_LANKA_REPORTS, SRI_LANKA_ASSIGN, SRI_LANKA_LEAD_DATA } = require("./crmDeskScope");
const BOOTSTRAP_MANAGER_PERMISSIONS = PERMISSIONS.filter(permission => !["website_analytics", "crm_view", "crm_team", "trading_approval", "portal_approval", "client_balances", "ib_funding_view", "crm_assign", "ib_approval", "crm_lead_data", "crm_data_bank", "crm_staff", "crm_sales_team", SRI_LANKA_REPORTS, SRI_LANKA_ASSIGN, SRI_LANKA_LEAD_DATA].includes(permission));

function createBootstrap({ admins = AdminAccount, logs = AuditLog, emails = () => process.env.ADMIN_BOOTSTRAP_MANAGERS || "", owners = ownerEmails } = {}) {
  return async () => {
    const configured = [...new Set(String(emails()).split(",").map(normalizeEmail).filter(Boolean))];
    if (!configured.length) return;
    const owner = owners()[0];
    if (!owner || configured.some(email => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)) throw new Error("Administrator bootstrap configuration is invalid.");
    const ownerAccount = await admins.findOneAndUpdate({ email: owner }, { $setOnInsert: { role: "owner", enabled: true, permissions: PERMISSIONS } }, { upsert: true, new: true, setDefaultsOnInsert: true });
    for (const email of configured) {
      if (owners().includes(email)) continue;
      // Existing records, including disabled managers, are never re-enabled by a restart.
      const result = await admins.updateOne({ email }, { $setOnInsert: { email, role: "manager", enabled: true, permissions: BOOTSTRAP_MANAGER_PERMISSIONS, invitedBy: ownerAccount._id, authVersion: 0 } }, { upsert: true, setDefaultsOnInsert: true });
      if (result.upsertedId) await logs.create({ requestId: crypto.randomUUID(), actorId: String(ownerAccount._id), actorEmail: owner, actorName: "Owner configuration", method: "SYSTEM", resource: "/api/staff", route: "/", event: "staff.bootstrap_created", targetId: String(result.upsertedId), statusCode: 201,
        details: { changedFields: ["email", "permissions", "enabled"], permissions: BOOTSTRAP_MANAGER_PERMISSIONS, enabled: true } });
    }
  };
}
module.exports = { createBootstrap, run: createBootstrap() };

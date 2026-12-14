const { SRI_LANKA, SRI_LANKA_REPORTS, SRI_LANKA_ASSIGN, SRI_LANKA_LEAD_DATA, canViewDeskReports } = require("./crmDeskScope");

const normalizeEmail = value => typeof value === "string" ? value.trim().toLowerCase() : "";
const PERMISSIONS = ["clients", "partners", "finance", "support", "enquiries", "content", "reports", "crm", "website_analytics", "crm_view", "crm_team", "trading_approval", "portal_approval", "client_balances", "ib_funding_view", "crm_assign", "ib_approval", "crm_lead_data", "crm_data_bank", "crm_staff", "crm_sales_team", SRI_LANKA_REPORTS, SRI_LANKA_ASSIGN, SRI_LANKA_LEAD_DATA];
function canManageLeadData(principal) {
  return principal?.adminRole === "owner" || (principal?.adminRole === "manager" &&
    principal.permissions?.includes("crm") && principal.permissions.includes("crm_lead_data"));
}
function canAssignCrm(principal) {
  return principal?.adminRole === "owner" ||
    (principal?.adminRole === "manager" && principal.permissions?.includes("crm_assign") === true);
}
function canApproveTrading(principal) {
  return principal?.isAdmin === true && (principal.adminRole === "owner" ||
    (principal.adminRole === "manager" && principal.permissions?.includes("trading_approval") === true));
}
function canApprovePortal(principal) {
  return principal?.isAdmin === true && (principal.adminRole === "owner" ||
    (principal.adminRole === "manager" && principal.permissions?.includes("portal_approval") === true));
}
const ownerEmails = () => String(process.env.ADMIN_OWNER_EMAILS || process.env.ADMIN_EMAILS || "").split(",").map(normalizeEmail).filter(Boolean);
function delegatedCallerFilter(actor) {
  return { role: "manager", invitedBy: { $ne: null }, archivedAt: null, email: { $nin: ownerEmails() },
    _id: { $ne: actor.id }, permissions: { $all: ["crm"], $nin: ["crm_staff"] } };
}
function roleFor(admin) {
  if (!admin || admin.enabled === false) return null;
  if (ownerEmails().includes(normalizeEmail(admin.email))) return "owner";
  if (admin.role === "manager" && admin.enabled === true && admin.invitedBy) return "manager";
  return null;
}
function permissionForRequest(req) {
  const path = String(req.originalUrl || "").split("?")[0].replace(/\/+$/, "");
  if (req.method === "POST" && ["/api/crm/session/activity", "/api/auth/admin/session/activity"].includes(path)) return "session";
  if (path === "/api/auth/admin/session" || path === "/api/operations/overview") return "session";
  if (["GET", "HEAD"].includes(req.method) && (path === "/api/mt5/balance-directory" ||
      /^\/api\/mt5\/clients\/[a-f\d]{24}\/balances(?:\/[1-9]\d{3,11})?$/i.test(path))) return "client_balances";
  if (req.method === "GET" && /^\/api\/crm\/ib-reports(?:\/|$)/.test(path)) return "ib_funding_view";
  if ((["GET", "HEAD"].includes(req.method) && path === "/api/crm/sri-lanka") ||
      (req.method === "POST" && ["/api/crm/sri-lanka/import", "/api/crm/sri-lanka/distribute"].includes(path))) return SRI_LANKA_LEAD_DATA;
  if (["GET", "HEAD"].includes(req.method) && req.query?.desk === SRI_LANKA &&
      ["/api/crm/distributions/options", "/api/crm/distributions/sources", "/api/crm/lead-assignments"].includes(path)) return SRI_LANKA_ASSIGN;
  if (req.body?.desk === SRI_LANKA && ((req.method === "POST" && path === "/api/crm/distributions") ||
      (req.method === "PATCH" && /^\/api\/crm\/leads\/[a-f\d]{24}\/assignment$/i.test(path)))) return SRI_LANKA_ASSIGN;
  if (req.method === "GET" && ["/api/crm/lead-assignments", "/api/crm/client-assignments"].includes(path)) return "crm_assign";
  if (req.method === "PATCH" && /^\/api\/crm\/(?:client-assignments\/[a-f\d]{24}|leads\/[a-f\d]{24}\/assignment)$/i.test(path)) return "crm_assign";
  if (req.method === "GET" && path === "/api/crm/client-financials") return "session"; // The handler checks each requested assignment or directory grant.
  if ((req.method === "GET" && path === "/api/ib") ||
      (req.method === "PUT" && /^\/api\/ib\/[^/]+\/approve$/.test(path))) return "ib_approval";
  if (path === "/api/analytics/report") return "website_analytics";
  if ((req.method === "PATCH" && /^\/api\/auth\/users\/[a-f\d]{24}\/portal-access$/i.test(path)) ||
      (req.method === "GET" && path === "/api/auth/portal-review-client")) return "portal_approval";
  if ((req.method === "POST" && /^\/api\/auth\/users\/[a-f\d]{24}\/trading-verification$/i.test(path)) ||
      (req.method === "GET" && path === "/api/auth/trading-review-client")) return "trading_approval";
  if (["GET", "HEAD"].includes(req.method) && canViewDeskReports(req.principal, req.query?.desk) &&
      ["/api/crm/overview", "/api/crm/calling-period", "/api/crm/sales-targets"].includes(path)) return SRI_LANKA_REPORTS;
  if (["GET", "HEAD"].includes(req.method) && ["/api/crm/overview", "/api/crm/calling-period"].includes(path)) return "crm_team";
  if (["GET", "HEAD"].includes(req.method) && /^\/api\/crm\/(?:overview|leads(?:\/[a-f\d]{24}\/history)?)$/i.test(path)) return "crm_view";
  if ((path === "/api/staff" && ["GET", "HEAD", "POST"].includes(req.method)) ||
      (req.method === "PATCH" && /^\/api\/(?:staff\/[a-f\d]{24}|crm\/team\/[a-f\d]{24}\/9ance)$/i.test(path))) return "crm_staff";
  if (path.startsWith("/api/staff") || path === "/api/operations/audit") return "owner";
  const module = path.split("/")[2];
  if (module === "auth") return /bank/i.test(path) ? "finance" : "clients";
  return { mt5: "finance", moneyplant: "finance", payment: "finance", ib: "partners", brokers: "partners", deals: "reports", tickets: "support", "support-chat": "support", blogs: "content", enquiries: "enquiries", operations: "reports", analytics: "owner", ai: "clients", crm: "crm" }[module] || "owner";
}
module.exports = { delegatedCallerFilter, normalizeEmail, PERMISSIONS, ownerEmails, roleFor, permissionForRequest, canApproveTrading, canApprovePortal, canAssignCrm, canManageLeadData };

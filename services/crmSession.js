const jwt = require("jsonwebtoken");

const crmIdleSeconds = 30 * 60;
const adminIdleSeconds = 2 * 60 * 60;
const audience = "bdfx-crm";
const adminAudience = "bdfx-admin";

function issueCrmSession(id, email, version, loginAt, now = Math.floor(Date.now() / 1000)) {
  const expiresAt = now + crmIdleSeconds;
  const token = jwt.sign({ kind: "admin", email, version, iat: loginAt, exp: expiresAt }, process.env.JWT_SECRET,
    { subject: String(id), issuer: "bdfx-auth", audience });
  return { token, expiresAt };
}

function issueAdminSession(id, email, version, loginAt, activityAt, crmAccess) {
  const expiresAt = activityAt + adminIdleSeconds;
  const token = jwt.sign({ kind: "admin", email, version, iat: loginAt, exp: expiresAt,
    ...(crmAccess && { separateCrmSession: true }) }, process.env.JWT_SECRET,
    { subject: String(id), issuer: "bdfx-auth", audience: adminAudience });
  return { token, expiresAt };
}

module.exports = { audience, adminAudience, crmIdleSeconds, adminIdleSeconds, issueCrmSession, issueAdminSession };

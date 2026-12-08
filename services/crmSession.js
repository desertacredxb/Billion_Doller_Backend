const jwt = require("jsonwebtoken");

const idleSeconds = 30 * 60;
const audience = "bdfx-crm";

function issueCrmSession(id, email, version, loginAt, now = Math.floor(Date.now() / 1000)) {
  const expiresAt = now + idleSeconds;
  const token = jwt.sign({ kind: "admin", email, version, iat: loginAt, exp: expiresAt }, process.env.JWT_SECRET,
    { subject: String(id), issuer: "bdfx-auth", audience });
  return { token, expiresAt };
}

module.exports = { audience, issueCrmSession };

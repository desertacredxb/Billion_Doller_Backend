const jwt = require("jsonwebtoken");
const { audience: crmAudience } = require("../services/crmSession");

const authMiddleware = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Access denied. No token." });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    if (!decoded || typeof decoded !== "object") throw new Error("Invalid token");
    const baseUrl = (req.baseUrl || "").toLowerCase();
    const crmRoute = baseUrl === "/api/crm";
    const sessionRead = baseUrl === "/api/auth" && req.method === "GET" && req.path === "/admin/session";
    if (decoded.aud === crmAudience && !(crmRoute || sessionRead)) return res.status(401).json({ message: "Administrator sign-in required." });
    if (crmRoute && decoded.separateCrmSession) return res.status(401).json({ message: "Please sign in to CRM again." });
    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({ message: "Invalid token" });
  }
};

module.exports = authMiddleware;

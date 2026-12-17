const { normalizePhone } = require("../utils/registrationIdentity");
const Lead = require("../models/CrmLead");
const User = require("../models/User");
const Call = require("../models/CrmCall");
const Staff = require("../models/AdminAccount");
const Broker = require("../models/Broker.model");
const { SRI_LANKA } = require("./crmDeskScope");

const PHONE_MASK = "••••••";
const EMAIL_MASK = "••••@••••";
const emailKey = value => String(value || "").trim().toLowerCase();
const phoneKey = value => String(value || "").replace(/\D/g, "").replace(/^00/, "");
const contactColumns = "email phone registrationUserId clientId";
const emptyContacts = () => ({ ids: new Set(), phones: new Set(), emails: new Set() });

function privateContactsEnabled(principal, env = process.env) {
  if (principal?.adminRole !== "manager") return false;
  // A CRM account ID allows the provider-side privacy check with one caller.
  const rollout = env.BDFX_CRM_PRIVATE_CONTACTS?.trim();
  return rollout === "true" || !!rollout && rollout.split(",").some(id => id.trim() === principal.id);
}

function maskPhone(value) {
  const digits = phoneKey(value);
  return digits.length > 5 ? "XXXXX" + digits.slice(-5) : PHONE_MASK;
}

function phoneSuffixSearch(keyword) {
  const suffix = /^(?:XXXXX)?(\d{5})$/i.exec(keyword)?.[1];
  return suffix ? suffix.split("").join("[\\s().-]*") + "[\\s().-]*$" : null;
}

function formerAgents(previous, next) {
  return [...new Set(previous.filter(Boolean).map(String))].filter(id => id !== String(next));
}

function rememberAgents(ids) {
  return ids.length ? { $addToSet: { crmFormerAgents: { $each: ids } } } : {};
}

async function invalidateAgents(ids, session) {
  if (ids.length) await Staff.updateMany({ _id: { $in: ids } }, { $inc: { crmContactRevision: 1 } }, { session });
}

// Only historical evidence is cached. Current assignees and explicit handovers
// are checked against the database on every contact-bearing response.
const historical = new Map();
async function historicalLeadIds(id) {
  const key = String(id);
  const cached = historical.get(key);
  if (cached && cached.until > Date.now()) return cached.ids;
  const pending = Promise.all([
    Call.distinct("lead", { agent: id, lead: { $ne: null } }),
    Call.distinct("refillLead", { refillAgent: id, refillLead: { $ne: null } }),
  ]).then(([worked, refills]) => [...worked, ...refills]);
  historical.set(key, { ids: pending, until: Date.now() + 300_000 });
  try { return await pending; }
  catch (error) { historical.delete(key); throw error; }
}

async function restrictedContacts(principal) {
  const id = principal.id;
  const historicalIds = await historicalLeadIds(id);
  const aliases = [principal.fullName, principal.email].map(emailKey).filter(Boolean);
  const leads = await Lead.find({ assignedTo: { $nin: [null, id] }, $or: [
    { crmFormerAgents: id }, { originalAgent: { $in: aliases, $gt: "" } }, { _id: { $in: historicalIds } },
  ] }).select(contactColumns).lean();
  const linked = leads.flatMap(l => [l.registrationUserId, l.clientId]).filter(Boolean);
  const users = await User.find({ $or: [
    { crmFormerAgents: id, crmAssignedAgent: { $nin: [null, id] } },
    { _id: { $in: linked }, crmAssignedAgent: { $ne: id } },
    { phone: { $in: leads.map(l => l.phone).filter(Boolean) }, crmAssignedAgent: { $ne: id } },
  ] }).select("email phone").lean();
  const records = [...leads, ...users];
  return {
    ids: new Set(records.map(row => String(row._id))),
    phones: new Set(records.map(row => phoneKey(row.phone)).filter(Boolean)),
    emails: new Set(records.map(row => emailKey(row.email)).filter(Boolean)),
  };
}

const emailToken = /[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const phoneToken = /\+?\d(?:[ ().-]*\d){6,15}(?!\d)/g;
const emailField = /(?:^email$|email(address|id)$|email$)/i;
const phoneField = /(?:phone|mobile|whatsapp)(?:[_-]?(?:numbers?|no))?s?$|^calling[_-]?party[_-]?b$/i;
const providerLine = /^(?:crm)?indiaVoiceDeskphone$|^deskphone$/i;
const textField = /(?:name|message|body|notes?|comment|text|description|subject|url|link|address|contact|label|title|html|content|from|recipient|to|source|reason|peer|answer|summary|error)$/i;
const privatePhoneToken = /(?<![a-z\d])\+?\d(?:[ ().\t\u00a0-]*\d){6,}(?![a-z\d])/gi;
const hasContact = /@|%40|(?:phone|email|mobile|whatsapp)(?:[_-]?(?:address|numbers?|id|no))?s?":|\d(?:[ ().\t\u00a0-]*\d){6}|%(?:2b|3[0-9])/i;

function maskContacts(body, hidden, serialized, privatePhones = false) {
  if (!privatePhones && !hidden.ids.size && !hidden.phones.size && !hidden.emails.size) return body;
  // Serialize with the same toJSON transforms as Express before masking.
  const output = JSON.parse(serialized || JSON.stringify(body));
  function visit(value, field, restricted) {
    if (Array.isArray(value)) return value.map(item => visit(item, field, restricted));
    if (value && typeof value === "object") {
      const row = restricted || [value.id, value._id, value.leadId, value.clientId, value.userId].some(id => typeof id === "string" && hidden.ids.has(id));
      for (const key of Object.keys(value)) value[key] = visit(value[key], key, row);
      return value;
    }
    if (value == null || value === "") return value;
    if (emailField.test(field) && (restricted || hidden.emails.has(emailKey(value)))) return EMAIL_MASK;
    if (phoneField.test(field) && (restricted || hidden.phones.has(phoneKey(value)))) return PHONE_MASK;
    if (privatePhones && phoneField.test(field) && !providerLine.test(field) &&
        ["string", "number"].includes(typeof value) && /\d/.test(value)) {
      return /^XXXXX\d{5}$/.test(value) ? value : maskPhone(value);
    }
    if (typeof value !== "string") return value;
    if (hidden.emails.has(emailKey(value))) return EMAIL_MASK;
    if (!textField.test(field)) return value;
    if (/%40/i.test(value)) {
      const clean = value.replace(/[A-Z0-9.!#$%&'*+_~-]+%40[A-Z0-9.-]+\.[A-Z]{2,}/gi,
        match => hidden.emails.has(emailKey(match.replace(/%40/i, "@"))) ? EMAIL_MASK : match);
      value = clean;
    }
    if (privatePhones && /%[a-f\d]{2}/i.test(value)) {
      // Decode URL escapes only for this comparison, keeping unrelated links intact.
      const decoded = value.replace(/%(?:2[0289bde]|3[0-9])/gi, escape => String.fromCharCode(parseInt(escape.slice(1), 16)));
      const masked = decoded.replace(privatePhoneToken, maskPhone);
      if (masked !== decoded) value = masked;
    }
    value = value.replace(emailToken, match => hidden.emails.has(emailKey(match)) ? EMAIL_MASK : match)
      .replace(phoneToken, match => hidden.phones.has(phoneKey(match)) ? PHONE_MASK : match);
    return privatePhones ? value.replace(privatePhoneToken, match => /^\d{4}-\d\d-\d\d$/.test(match) ? match : maskPhone(match)) : value;
  }
  return visit(output, "", false);
}

async function responseContacts(principal) {
  if (principal.adminRole === "manager") return restrictedContacts(principal);
  // A linked agent can also enter the IB portal with a separate client login.
  const ib = await Broker.findOne({ status: "approved", email: emailKey(principal.email),
    $or: [{ user: principal.id }, { user: null }] }).select("_id").lean();
  const links = [{ email: emailKey(principal.email) }];
  if (ib) links.push({ crmIbId: ib._id });
  const agents = await Staff.find({ role: "manager", $or: links }).select("email fullName").lean();
  const combined = emptyContacts();
  for (const agent of agents) {
    const linked = { id: String(agent._id), fullName: agent.fullName, email: agent.email, adminRole: "manager" };
    combined.privatePhones ||= privateContactsEnabled(linked);
    const hidden = await restrictedContacts(linked);
    for (const key of ["ids", "phones", "emails"]) for (const value of hidden[key]) combined[key].add(value);
  }
  return combined;
}

function protectStaffContacts(load = responseContacts, env = process.env) {
  return (req, res, next) => {
    const send = res.json.bind(res);
    res.json = function (body) {
      const principal = req.principal;
      const path = req.originalUrl?.split("?")[0].replace(/\/+$/, "") || "";
      const staff = principal?.adminRole === "manager";
      const ibPortal = principal?.isAdmin === false && path.startsWith("/api/ib/");
      const delegatedSriLanka = staff && (path === "/api/crm/sri-lanka" ||
        (path === "/api/crm/lead-assignments" && req.query?.desk === SRI_LANKA));
      const privatePhones = privateContactsEnabled(principal, env) || delegatedSriLanka;
      const overview = path === "/api/crm/overview";
      if ((!staff && !ibPortal) || !body || path === "/api/auth/admin/session" || (overview && !privatePhones)) return send(body);
      // Only echo a manually supplied dial-pad number after the dialer authorizes it.
      // Lookups by lead ID and every other contact-bearing response still use normal masking.
      if (!privatePhones && staff && req.method === "POST" && path === "/api/crm/browser-dial" && !req.body?.leadId &&
          Object.keys(body).length === 1 && typeof body.phone === "string" &&
          body.phone === normalizePhone(req.body?.phone)) return send(body);
      const serialized = JSON.stringify(body);
      if (!hasContact.test(serialized)) return send(body);
      Promise.resolve().then(() => overview ? emptyContacts() : load(principal)).then(hidden => {
        if (privatePhones || hidden.privatePhones) res.set("Cache-Control", "private, no-store");
        return send(maskContacts(body, hidden, serialized, privatePhones || hidden.privatePhones));
      }).catch(() => {
        if (!res.headersSent) { res.status(503); send({ message: "Client contact visibility could not be verified. Please refresh." }); }
      });
      return res;
    };
    next();
  };
}

module.exports = { formerAgents, rememberAgents, invalidateAgents, restrictedContacts, maskContacts, protectStaffContacts,
  privateContactsEnabled, phoneSuffixSearch };

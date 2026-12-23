const Lead = require("../models/CrmLead");
const { CrmError } = require("./crm.service");

const BATCH = 5000;
// Every +91 number sorts inside this range, so each page is a scan of the unique phone index.
const INDIA = { $gte: "+91", $lt: "+92" };
const columns = "leadId phone name contactName registrationName email source originalAgent assignedTo assignedAt clientId registrationUserId registeredAt accountOpened status followUpAt lastOutcome lastNote lastOutcomeAt createdAt";

// Leads that must not reach another team's calling queue without a separate owner decision.
function holdReason(lead) {
  if (lead.lastOutcome === "do_not_call") return "Do not call back";
  if (lead.accountOpened === true) return "Account opened";
  if (lead.clientId || lead.registrationUserId || lead.registeredAt) return "Registered client";
  if (!/^\+91\d{10}$/.test(lead.phone)) return "Not a 10-digit Indian number";
  return "";
}

function row(lead) {
  return {
    leadId: lead.leadId,
    phone: lead.phone,
    name: lead.contactName || lead.registrationName || lead.name || "",
    email: lead.email || "",
    source: lead.source || "",
    originalAgent: lead.originalAgent || "",
    assignedTo: lead.assignedTo ? String(lead.assignedTo) : "",
    assignedAt: lead.assignedAt || null,
    status: lead.status || "",
    outcome: lead.lastOutcome || "",
    outcomeAt: lead.lastOutcomeAt || null,
    followUpAt: lead.followUpAt || null,
    note: lead.lastNote || "",
    registeredAt: lead.registeredAt || null,
    createdAt: lead.createdAt || null,
    hold: holdReason(lead),
  };
}

function assertIndiaCursor(after) {
  if (after !== undefined && (typeof after !== "string" || !/^\+91\d{1,13}$/.test(after))) {
    throw new CrmError(400, "Invalid export cursor.");
  }
}

async function exportIndiaLeads(after) {
  assertIndiaCursor(after);
  const phone = after ? { $gt: after, $lt: INDIA.$lt } : INDIA;
  const [leads, total] = await Promise.all([
    Lead.find({ phone }).sort({ phone: 1 }).limit(BATCH + 1).select(columns).lean(),
    after ? null : Lead.countDocuments({ phone: INDIA }),
  ]);
  const page = leads.slice(0, BATCH);
  return { rows: page.map(row), next: leads.length > BATCH ? page.at(-1).phone : null, ...(after ? {} : { total }) };
}

module.exports = { BATCH, INDIA, assertIndiaCursor, exportIndiaLeads };

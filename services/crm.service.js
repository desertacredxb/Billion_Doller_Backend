const { formerAgents, rememberAgents, invalidateAgents, privateContactsEnabled, phoneSuffixSearch } = require("./crmContactPrivacy");
const { createHash, randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const { canAssignCrm } = require("./adminPolicy");
const { SRI_LANKA, countryDesks, countryDeskIds, isCountryDesk, mainDesk, deskOf, deskFilter, canViewDeskReports, canAssignSriLankaLeads, canManageSriLankaLeadData } = require("./crmDeskScope");
const { teamBankSnapshots, summaryQueryOptions, invalidateLeadSnapshots } = require("./crmLeadSnapshots");
const Lead = require("../models/CrmLead");
const Call = require("../models/CrmCall");
const AssignmentLock = require("../models/CrmAssignmentLock");
const Staff = require("../models/AdminAccount");
const User = require("../models/User");
const Account = require("../models/account.model");
const Order = require("../models/Order");
const identity = require("../utils/registrationIdentity");

const { target: TARGET, confirmedCounts } = require("./crmConnected.service");
const { readCallingRoster, callingStaff, resolveAliases, dailyCallingTarget } = require("./crmTargetRoster");
const { callingCycle, currentSchedule, matchedSchedule, scheduledFraction } = require("./crmCallingSchedule.service");
const attendance = require("./crmAttendance.service");
const DAY_MS = 86_400_000;
const DUBAI_OFFSET = 4 * 3_600_000;
const REMINDER_OUTCOMES = new Set(["call_back", "follow_up"]);
const OUTCOMES = ["ringing_but_no_response", "switched_off", "not_reachable", "number_forwarded_to_voicemail", ...REMINDER_OUTCOMES, "no_answer", "busy", "no_incoming_calls", "language_barrier", "wrong_number", "invalid_number", "number_not_in_use", "connected", "not_interested", "qualified", "account_registered", "do_not_call"];
const CLOSED = new Set(["invalid_number", "wrong_number", "number_not_in_use", "not_interested", "do_not_call"]);
const PURCHASED_SOURCE = /^(COMEXFOREX|purchased data)$/i;
const staffFilter = { enabled: true, role: "manager", invitedBy: { $ne: null }, permissions: "crm" };
const { indiaVoiceConfigured } = require("./crmIndiaVoiceConfig");
const hashmiAgentPattern = /^[1-9]\d{0,11}$/;
const transferableLead = { status: { $ne: "closed" }, lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] } };
const contactable = { lastOutcome: { $ne: "do_not_call" } };
const unworkedFilter = { status: "new", accountOpened: { $ne: true } };
const unassignedFilter = { assignedTo: null, assignmentPending: false, ...unworkedFilter, ...contactable };
const pendingCallFilter = { ...unworkedFilter, assignedTo: { $ne: null }, lastOutcome: { $in: [null, ""] }, followUpAt: null };
const awaitingRemarkFilter = { status: "worked", lastOutcome: { $in: [null, ""] } };
const savedRemarkFilter = { lastOutcome: { $type: "string", $ne: "" } };
const registeredLeadFilter = { registeredAt: { $type: "date" } };
const bankFilter = { ...unassignedFilter, ...mainDesk, manualDistributionOnly: { $ne: true } };
function availableBank(desk) {
  return { ...bankFilter, ...deskFilter(desk) };
}
const objectIdPattern = /^[a-f\d]{24}$/i;
const requestIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const indexReadiness = new WeakMap();

class CrmError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function clean(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function asId(value) {
  if (!objectIdPattern.test(String(value || ""))) throw new CrmError(400, "Invalid CRM record ID.");
  return new mongoose.Types.ObjectId(value);
}

function assertRequestId(value) {
  if (typeof value !== "string" || !requestIdPattern.test(value)) throw new CrmError(400, "Invalid request ID.");
}

function dubaiDay(date, now = new Date()) {
  const day = date || new Date(now.getTime() + DUBAI_OFFSET).toISOString().slice(0, 10);
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new CrmError(400, "Choose a valid Dubai date.");
  const start = new Date(day + "T00:00:00+04:00");
  if (!Number.isFinite(+start) || new Date(+start + DUBAI_OFFSET).toISOString().slice(0, 10) !== day) {
    throw new CrmError(400, "Choose a valid Dubai date.");
  }
  return { day, start, end: new Date(+start + DAY_MS) };
}

function staffScope(principal, scope, requestedDesk) {
  return { ...deskFilter(deskOf(principal, requestedDesk)),
    ...(canViewTeam(principal, scope) ? {} : { assignedTo: asId(principal.id) }) };
}

function canViewTeam(principal, scope) {
  if (principal.adminRole !== "owner" && deskOf(principal)) return false;
  if (scope === "team" && principal.adminRole === "manager" && principal.permissions?.includes("crm") &&
      principal.permissions.includes("crm_data_bank")) return true;
  return principal.adminRole === "owner" || (principal.permissions?.includes("crm_view") && !principal.permissions.includes("crm"));
}

function readyFilter(now) {
  return { ...contactable, $or: [unworkedFilter, { status: "follow_up", followUpAt: { $lte: now } }] };
}

function pageNumber(value) {
  return Math.min(1_000_000, Math.max(1, Number.parseInt(value, 10) || 1));
}

function activeStaff(mappedOnly = false, desk) {
  const eligible = indiaVoiceConfigured()
    ? { crmIndiaVoiceDeskphone: { $type: "string", $gt: "" }, crmIndiaVoiceAgentNumber: { $type: "string", $gt: "" } }
    : { _id: { $in: [] } };
  const filter = mappedOnly ? { ...staffFilter, ...mainDesk, ...eligible } :
    desk === undefined ? staffFilter : { ...staffFilter, ...deskFilter(desk) };
  return Staff.find(filter).select("_id fullName email permissions archivedAt crmDesk crmTargets crmIndiaVoiceDeskphone crmIndiaVoiceAgentNumber crmIndiaVoiceSipUser crmIndiaVoiceExtension").sort({ fullName: 1, _id: 1 }).lean();
}

async function lockSriLankaRecipients(agents, session) {
  // Write the staff rows in the same transaction so a desk move or deactivation cannot race the assignment.
  const { matchedCount } = await Staff.updateMany({ ...staffFilter, _id: { $in: agents }, crmDesk: SRI_LANKA, archivedAt: null },
    { $inc: { crmContactRevision: 1 } }, { session, timestamps: false });
  if (matchedCount !== agents.length) throw new CrmError(409, "Refresh the team and select active Sri Lanka agents.");
}

function staffKeys(staff) {
  const keys = new Map();
  for (const agent of staff) {
    for (const key of new Set([agent.email, agent.fullName].filter(Boolean).map(value => value.trim().toLowerCase()))) {
      keys.set(key, keys.has(key) ? null : agent);
    }
  }
  return keys;
}

function formatLead(lead) {
  return {
    id: String(lead._id),
    leadId: lead.leadId,
    name: lead.contactName || lead.client?.fullName || lead.registrationName || lead.name,
    phone: lead.phone,
    email: lead.email,
    source: lead.source,
    assignedTo: lead.assignedTo,
    assignedAt: lead.assignedAt,
    assignmentPending: lead.assignmentPending,
    originalAgent: lead.originalAgent,
    status: lead.status,
    followUpAt: lead.followUpAt,
    outcome: lead.lastOutcome,
    note: lead.lastNote,
    registeredAt: lead.registeredAt,
    accountOpened: lead.accountOpened === true,
    lastCallId: lead.dialRequest?.callId,
  };
}

function ensureCrmIndexes(model) {
  if (!indexReadiness.has(model)) {
    // Model.init() can retain an auto-create failure from before MongoDB connects.
    const ready = (async () => {
      for (const [keys, options] of model.schema.indexes()) {
        await model.collection.createIndex(keys, options);
      }
    })().catch(error => {
      indexReadiness.delete(model);
      throw error;
    });
    indexReadiness.set(model, ready);
  }
  return indexReadiness.get(model);
}

async function insertNew(model, operations) {
  await ensureCrmIndexes(model);
  try {
    return (await model.bulkWrite(operations, { ordered: false })).upsertedCount;
  } catch (error) {
    if (!error.writeErrors?.length || error.writeErrors.some(item => item.code !== 11000) || !error.result) throw error;
    return error.result.upsertedCount;
  }
}

async function syncRegisteredLeads(registrations) {
  if (!registrations.length) return 0;
  const manualAgentIds = registrations.map(row => row.manualAgent).filter(Boolean);
  const indiaAgents = new Set(manualAgentIds.length ? (await Staff.distinct("_id", { ...staffFilter, ...mainDesk,
    _id: { $in: manualAgentIds } })).map(String) : []);
  const now = new Date();
  const inserted = await insertNew(Lead, registrations.map(({ userId, phone, name, registeredAt, accountOpened, manualAgent }) => ({
    updateOne: {
      filter: { phone, registrationUserId: { $in: [null, userId] }, clientId: { $in: [null, userId] } },
      update: {
        $setOnInsert: { leadId: "BDFX-" + randomUUID(), phone, name: clean(name, 150), source: "Website registration", createdAt: now, updatedAt: now,
          ...(indiaAgents.has(String(manualAgent)) ? { assignedTo: manualAgent, assignedAt: now } : {}) },
        $set: { registrationUserId: userId, registrationName: clean(name, 150), registeredAt, accountOpened },
      },
      upsert: true,
      timestamps: false,
    },
  })));
  await fillMissingLeadEmails(registrations.map(row => ({ phone: row.phone, email: row.email, registrationUserId: row.userId })));
  return inserted;
}

async function fillMissingLeadEmails(rows, scope = {}) {
  const updates = rows.flatMap(({ phone, email, registrationUserId }) => {
    const valid = identity.normalizeEmail(email);
    if (!valid) return [];
    return [{ updateOne: {
      filter: { phone, ...scope, email: { $in: [null, ""] }, ...(registrationUserId ? { registrationUserId } : {}) },
      update: { $set: { email: valid } },
    } }];
  });
  return updates.length ? (await Lead.bulkWrite(updates, { ordered: false })).modifiedCount : 0;
}

async function importLeadEmails(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) throw new CrmError(400, "Upload up to 100 rows per request.");
  const rejected = [];
  const emails = new Map();
  const conflicts = new Set();
  for (const [index, row] of rows.entries()) {
    const phone = identity.normalizePhone(clean(row?.phone, 50));
    const email = identity.normalizeEmail(row?.email);
    const line = Number.isSafeInteger(row?.row) ? row.row : index + 2;
    if (!row?.email) continue;
    if (!phone || !email) { rejected.push({ row: line, reason: "Enter a valid international phone number and email." }); continue; }
    if (emails.has(phone) && emails.get(phone) !== email) {
      conflicts.add(phone);
      rejected.push({ row: line, reason: "Conflicting email addresses for this phone number." });
    } else emails.set(phone, email);
  }
  for (const phone of conflicts) emails.delete(phone);
  const emailsAdded = await fillMissingLeadEmails(Array.from(emails, ([phone, email]) => ({ phone, email })), mainDesk);
  return { emailsAdded, rejected };
}

async function importLeads(rows, reserve = false, { preserveSource = false } = {}) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) {
    throw new CrmError(400, "Upload up to 100 lead rows per request.");
  }
  const agents = staffKeys(await activeStaff(true));
  const explicitIds = rows.map(row => clean(row?.clientId, 100)).filter(value => objectIdPattern.test(value));
  const clients = explicitIds.length
    ? await User.find({ _id: { $in: explicitIds }, isVerified: true }).select("phone").lean()
    : [];
  const clientPhone = new Map(clients.map(client => [String(client._id), identity.normalizePhone(client.phone)]));
  const now = new Date();
  const operations = [];
  const rejected = [];
  const seen = new Set();
  const importEmails = new Map();
  let duplicates = 0;
  for (const [index, row] of rows.entries()) {
    const line = Number.isSafeInteger(row?.row) && row.row > 0 ? row.row : index + 2;
    const phone = identity.normalizePhone(clean(row?.phone, 50));
    if (!phone) {
      rejected.push({ row: line, reason: "Enter a valid phone number with country code." });
      continue;
    }
    const rawLeadId = typeof row?.leadId === "string" ? row.leadId.trim() : "";
    if (rawLeadId.length > 100) {
      rejected.push({ row: line, reason: "Lead ID is too long." });
      continue;
    }
    const rawEmail = typeof row?.email === "string" ? row.email.trim() : "";
    const email = identity.normalizeEmail(rawEmail);
    if (rawEmail && !email) {
      rejected.push({ row: line, reason: "Enter a valid email address or leave it blank." });
      continue;
    }
    if (seen.has(phone)) {
      if (email && !importEmails.has(phone)) importEmails.set(phone, email);
      duplicates++;
      continue;
    }
    const originalAgent = clean(row?.creditedAgent, 254).toLowerCase();
    const doNotCall = row?.doNotCall === true;
    const agent = doNotCall ? null : agents.get(originalAgent);
    const clientId = clean(row?.clientId, 100);
    const assignedDay = clean(row?.assignedDate, 25);
    let assignedAt = agent ? now : null;
    if (assignedDay && originalAgent) {
      try { assignedAt = dubaiDay(assignedDay).start; }
      catch {
        rejected.push({ row: line, reason: "Assigned date must be YYYY-MM-DD." });
        continue;
      }
    }
    seen.add(phone);
    if (email) importEmails.set(phone, email);
    operations.push({ updateOne: {
      filter: { phone },
      update: { $setOnInsert: {
        leadId: rawLeadId || "BDFX-" + randomUUID(),
        phone,
        name: clean(row?.name, 150),
        email: email || "",
        source: preserveSource ? row.source : clean(row?.source, 100) || "Upload",
        lastNote: clean(row?.note, 1500),
        originalAgent,
        assignedTo: agent?._id || null,
        assignedAt,
        ...(reserve && !originalAgent && !doNotCall ? { manualDistributionOnly: true } : {}),
        assignmentPending: Boolean(!doNotCall && originalAgent && !agent),
        clientId: clientPhone.get(clientId) === phone ? clientId : null,
        status: doNotCall ? "closed" : "new",
        lastOutcome: doNotCall ? "do_not_call" : undefined,
        createdAt: now,
        updatedAt: now,
      } },
      upsert: true,
      timestamps: false,
    } });
  }
  if (!operations.length) return { imported: 0, duplicates, rejected };
  const imported = await insertNew(Lead, operations);
  if (imported) invalidateLeadSnapshots(null);
  const emailsAdded = await fillMissingLeadEmails(Array.from(importEmails, ([phone, email]) => ({ phone, email })), mainDesk);
  return { imported, duplicates: duplicates + operations.length - imported, rejected, ...(emailsAdded ? { emailsAdded } : {}) };
}

function parseTime(value) {
  const raw = clean(value, 40);
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
  const time = new Date(raw);
  return Number.isFinite(+time) ? time : null;
}

function leadOutcomeUpdate(event) {
  const status = CLOSED.has(event.outcome) ? "closed" : event.followUpAt ? "follow_up" : event.outcome === "qualified" ? "qualified" : "worked";
  const keepsOptOut = event.outcome === "do_not_call" ? {} : {
    ...(!CLOSED.has(event.outcome) ? { $and: [{ $or: [{ reminderSetAt: null }, { reminderSetAt: { $lte: event.occurredAt } }] }] } : {}),
    lastOutcome: { $nin: event.outcome === "number_not_in_use" ? ["do_not_call"] : ["do_not_call", "number_not_in_use"] },
    $or: [{ lastOutcomeAt: null }, { lastOutcomeAt: { $lte: event.occurredAt } }],
  };
  return {
    filter: { _id: event.lead, ...keepsOptOut },
    update: { $set: { status, followUpAt: event.followUpAt, lastOutcome: event.outcome, lastNote: event.note, lastOutcomeAt: event.occurredAt,
      ...(event.outcome === "do_not_call" ? { assignmentPending: false } : {}) } },
  };
}

async function importOutcomes(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) {
    throw new CrmError(400, "Upload up to 100 call rows per request.");
  }
  const [staff, matched] = await Promise.all([
    activeStaff(),
    Lead.find({ ...mainDesk, leadId: { $in: rows.map(row => clean(row?.leadId, 100)) } }).select("_id leadId").lean(),
  ]);
  const names = staffKeys(staff);
  const leads = new Map(matched.map(lead => [lead.leadId, lead._id]));
  const rejected = [];
  const operations = [];
  for (const [index, row] of rows.entries()) {
    const line = Number.isSafeInteger(row?.row) && row.row > 0 ? row.row : index + 2;
    const lead = leads.get(clean(row?.leadId, 100));
    const agent = names.get(clean(row?.caller, 254).toLowerCase())?._id;
    const occurredAt = parseTime(row?.occurredAt);
    const rawOutcome = clean(row?.outcome, 60).toLowerCase().replace(/[\s-]+/g, "_");
    const aliases = { interested: "qualified", account_register: "account_registered", switch_off: "switched_off", number_forwarded_to_voice_mail: "number_forwarded_to_voicemail" };
    const outcome = Object.hasOwn(aliases, rawOutcome) ? aliases[rawOutcome] : rawOutcome;
    const followUpAt = row?.followUpAt && !CLOSED.has(outcome) ? parseTime(row.followUpAt) : null;
    if (!lead || !agent || !occurredAt || !OUTCOMES.includes(outcome) || (row.followUpAt && !CLOSED.has(outcome) && !followUpAt)) {
      rejected.push({ row: line, reason: "Match the Lead ID and CRM caller and check the call time, outcome and callback date." });
      continue;
    }
    const callId = clean(row?.callId, 120);
    const providerCallId = /^[a-z\d_-]{1,120}$/i.test(callId) ? callId : undefined;
    const fingerprint = JSON.stringify([String(lead), String(agent), occurredAt.toISOString(), outcome, providerCallId || ""]);
    const eventKey = "import:" + createHash("sha256").update(fingerprint).digest("hex");
    const event = { kind: "outcome", agent, lead, occurredAt, outcome, followUpAt,
      note: clean(row?.note, 1500), ...(providerCallId ? { providerCallId } : {}) };
    operations.push({ updateOne: { filter: { eventKey }, update: { $setOnInsert: event }, upsert: true, timestamps: false } });
  }
  if (!operations.length) return { imported: 0, duplicates: 0, rejected };
  const imported = await insertNew(Call, operations);
  const persisted = await Call.find({ eventKey: { $in: operations.map(item => item.updateOne.filter.eventKey) } }).lean();
  const latest = new Map();
  for (const event of persisted) {
    const key = String(event.lead);
    const previous = latest.get(key);
    if (!previous || event.outcome === "do_not_call" ||
        (previous.outcome !== "do_not_call" && +previous.occurredAt <= +event.occurredAt)) latest.set(key, event);
  }
  await Lead.bulkWrite([...latest.values()].map(event => ({ updateOne: leadOutcomeUpdate(event) })), { ordered: false });
  return { imported, duplicates: operations.length - imported, rejected };
}

// Read persisted customer attempts so a retry or an older import can repair a missed queue update.
async function reconcileAttemptedLeads(leadIds, { calls = Call, leads = Lead } = {}) {
  const attempts = calls.aggregate([
    { $match: { kind: { $in: ["hashmi", "indiavoice", "voiger"] }, attempted: true,
      lead: leadIds ? { $in: leadIds } : { $type: "objectId" } } },
    { $group: { _id: { lead: "$lead", agent: "$agent" }, lastAttempt: { $max: "$occurredAt" } } },
  ]).allowDiskUse(true).cursor({ batchSize: 200 });
  let writes = [];
  let corrected = 0;
  async function flush() {
    corrected += (await leads.bulkWrite(writes, { ordered: false })).modifiedCount;
    writes = [];
  }
  for await (const { _id, lastAttempt } of attempts) {
    writes.push({ updateOne: {
      filter: { _id: _id.lead, status: "new", lastOutcome: null, followUpAt: null, accountOpened: { $ne: true },
        $and: [
          { $or: [{ registeredAt: null }, { registeredAt: { $lte: lastAttempt } }] },
          { $or: [
            { assignedTo: _id.agent, assignedAt: { $lte: lastAttempt } },
            { assignedTo: null, assignedAt: null, assignmentPending: false, source: "Hashmi call history" },
          ] },
        ] },
      update: { $set: { status: "worked" } },
    } });
    if (writes.length === 200) await flush();
  }
  if (writes.length) await flush();
  return corrected;
}

async function progress(staff, date, now = new Date(), aliases = [], desk = null) {
  const sriLanka = desk === SRI_LANKA;
  const providers = sriLanka ? ["voiger"] : ["hashmi", "indiavoice"];
  const ids = staff.map(agent => agent._id);
  const reportAliases = desk ? [] : aliases;
  const activeIds = new Set(ids.map(String));
  const lookupIds = ids.concat(reportAliases.filter(alias => activeIds.has(String(alias.current))).map(alias => alias.previous));
  const [queues, counts, pickups] = await Promise.all([
    Lead.aggregate([
      { $match: { ...deskFilter(desk), assignedTo: { $in: ids }, ...readyFilter(now) } },
      { $group: { _id: "$assignedTo", ready: { $sum: 1 } } },
    ]),
    Call.aggregate([
      { $match: { agent: { $in: ids }, occurredAt: { $gte: date.start, $lt: date.end },
        ...(desk ? { kind: sriLanka ? { $in: ["outcome", "voiger"] } : "outcome" } :
          { refillDesk: { $nin: countryDeskIds }, kind: { $ne: "voiger" } }) } },
      // Match older outcomes using their lead when the event predates desk-specific refills.
      ...(desk ? [
        { $lookup: { from: Lead.collection.name, localField: "lead", foreignField: "_id", as: "leadDesk",
          pipeline: [{ $project: { crmDesk: 1 } }] } },
        { $match: { $or: [...(sriLanka ? [{ kind: "voiger" }] : []), { refillDesk: desk }, { refillDesk: null, "leadDesk.crmDesk": desk }] } },
      ] : []),
      { $group: {
        _id: "$agent",
        verified: { $sum: { $cond: [{ $and: [{ $in: ["$kind", providers] }, "$attempted"] }, 1, 0] } },
        kinds: { $addToSet: "$kind" },
        logged: { $sum: { $cond: [{ $eq: ["$kind", "outcome"] }, 1, 0] } },
        lastActivityAt: { $max: "$occurredAt" },
        talkSeconds: { $sum: { $cond: [{ $in: ["$kind", providers] }, "$talkSeconds", 0] } },
        ...(sriLanka && { missingTalkTime: { $max: { $cond: [{ $and: [
          { $eq: ["$kind", "voiger"] }, "$connected", { $eq: [{ $ifNull: ["$talkSeconds", null] }, null] },
        ] }, 1, 0] } } }),
      } },
    ]),
    !desk || sriLanka ? confirmedCounts(date.start, date.end, lookupIds, reportAliases, desk) : [],
  ]);
  const byQueue = new Map(queues.map(item => [String(item._id), item.ready]));
  const byCall = new Map(counts.map(item => [String(item._id), item]));
  const byPickup = new Map(pickups.map(row => [String(row._id.agent), row]));
  return new Map(staff.map(agent => {
    const key = String(agent._id);
    const { verified = 0, kinds = [], logged = 0, talkSeconds = 0, lastActivityAt = null, missingTalkTime } = byCall.get(key) || {};
    const { unique = 0, repeats = 0, unresolved = 0, targetUnique = 0 } = byPickup.get(key) || {};
    const dialer = isCountryDesk(agent.crmDesk) ? "external" : "9ance";
    const dialerMapped = dialer === "9ance" && Boolean(indiaVoiceConfigured() && agent.crmIndiaVoiceDeskphone && agent.crmIndiaVoiceAgentNumber);
    const providerReported = kinds.includes(sriLanka ? "voiger" : "indiavoice");
    return [key, { ready: byQueue.get(key) || 0, verified, connected: unique + repeats + unresolved,
      uniqueConnected: targetUnique, logged, talkSeconds, lastActivityAt, dialer, dialerMapped, providerReported,
      ...(missingTalkTime && { talkTimeAvailable: false }) }];
  }));
}

function planAssignments(staff, stats, available) {
  // Start an empty queue with one fresh number. The daily performance target never limits supply.
  const empty = staff.filter(agent => !(stats.get(String(agent._id))?.ready > 0));
  return available.slice(0, empty.length).map((lead, i) => ({ lead: lead._id, agent: empty[i]._id }));
}

async function distribute(desk = null) {
  const now = new Date();
  const token = randomUUID();
  const country = isCountryDesk(desk) ? countryDesks[desk] : null;
  const lock = { _id: country ? country.slug + "-leads" : "leads" };
  try {
    await AssignmentLock.updateOne({ ...lock, expiresAt: { $lte: now } },
      { $set: { token, expiresAt: new Date(+now + 60_000) } }, { upsert: true });
  } catch (error) {
    if (error.code === 11000) return { assigned: 0, busy: true };
    throw error;
  }
  try {
    const staff = await activeStaff(!country, desk);
    if (!staff.length) return { assigned: 0 };
    const keys = staffKeys(staff);
    const aliasUpdates = country ? [] : [...keys].flatMap(([key, agent]) => agent ? [{
      updateMany: {
        filter: { ...mainDesk, assignedTo: null, assignmentPending: true, originalAgent: key, ...contactable },
        update: [{ $set: { assignedTo: agent._id, assignmentPending: false, assignedAt: { $ifNull: ["$assignedAt", now] } } }],
      },
    }] : []);
    const credited = aliasUpdates.length ? (await Lead.bulkWrite(aliasUpdates, { ordered: false })).modifiedCount : 0;
    const stock = await Lead.aggregate([
      { $match: { ...deskFilter(desk), assignedTo: { $in: staff.map(agent => agent._id) }, ...unworkedFilter, lastOutcome: null } },
      { $group: { _id: "$assignedTo", ready: { $sum: 1 } } },
    ]);
    const stats = new Map(stock.map(row => [String(row._id), row]));
    const capacity = staff.filter(agent => !stats.has(String(agent._id))).length;
    if (!capacity) return { assigned: credited };
    const bank = availableBank(desk);
    const available = await Lead.find(bank).sort({ registeredAt: -1, createdAt: 1, _id: 1 }).limit(capacity).select("_id").lean();
    const plan = planAssignments(staff, stats, available);
    if (!plan.length) return { assigned: credited };
    const result = await Lead.bulkWrite(plan.map(({ lead, agent }) => ({
      updateOne: { filter: { ...bank, _id: lead }, update: { $set: { assignedTo: agent, assignedAt: now } } },
    })), { ordered: false });
    return { assigned: credited + result.modifiedCount };
  } finally {
    await AssignmentLock.deleteOne({ ...lock, token });
  }
}

function dataBankCounts(assignedTo = null, session, desk = null) {
  if (assignedTo || session) return countDataBank(assignedTo, session, desk);
  return teamBankSnapshots.read(desk, () => countDataBank(null, undefined, desk));
}

async function countDataBank(assignedTo, session, desk) {
  const facets = {
    remarks: [{ $group: { _id: { $ifNull: ["$lastOutcome", ""] }, count: { $sum: 1 } } }],
    registrations: [{ $match: registeredLeadFilter }, { $count: "count" }],
  };
  const pipeline = [{ $match: { ...deskFilter(desk), ...(assignedTo ? { assignedTo } : {}) } }];
  if (assignedTo) {
    facets.awaitingRemark = [{ $match: awaitingRemarkFilter }, { $count: "count" }];
    facets.pendingCalls = [{ $match: pendingCallFilter }, { $count: "count" }];
  } else {
    facets.stock = [
      { $match: unassignedFilter },
      { $group: { _id: null, available: { $sum: 1 }, reserved: { $sum: { $cond: [{ $eq: ["$manualDistributionOnly", true] }, 1, 0] } } } },
    ];
  }
  const query = Lead.aggregate([...pipeline, { $facet: facets }], !assignedTo && !session ? summaryQueryOptions : undefined);
  const [counts] = await (session ? query.session(session) : query);
  const byRemark = new Map(counts.remarks.map(row => [row._id, row.count]));
  const summary = {
    total: counts.remarks.reduce((sum, row) => sum + row.count, 0),
    remarks: Object.fromEntries(OUTCOMES.map(outcome => [outcome, byRemark.get(outcome) || 0])),
    withoutRemark: byRemark.get("") || 0,
    websiteRegistrations: counts.registrations[0]?.count || 0,
  };
  if (assignedTo) return {
    ...summary, pendingToCall: counts.pendingCalls[0]?.count || 0,
    awaitingRemark: counts.awaitingRemark[0]?.count || 0,
    withRemark: summary.total - summary.withoutRemark,
  };
  const { available = 0, reserved = 0 } = counts.stock[0] || {};
  return { ...summary, available, autoAvailable: available - reserved };
}

async function teamDataBanks() {
  return Promise.all([null, ...countryDeskIds].map(async desk => {
    const filter = deskFilter(desk);
    const [total, available] = await Promise.all([
      Lead.countDocuments(filter),
      Lead.countDocuments({ ...filter, ...unassignedFilter, lastOutcome: null }),
    ]);
    return { desk: desk || "india", total, available };
  }));
}

async function overview(principal, day, scope, requestedDesk) {
  const date = dubaiDay(day);
  const owner = principal.adminRole === "owner";
  const deskReports = canViewDeskReports(principal, requestedDesk);
  const desk = deskReports ? requestedDesk : deskOf(principal, requestedDesk);
  const team = canViewTeam(principal) || (!desk && principal.permissions?.includes("crm_team") && !principal.permissions.includes("crm"));
  const teamBank = !deskReports && (team || canViewTeam(principal, scope));
  const callerWithTeamReport = !desk && principal.adminRole === "manager" && principal.permissions?.includes("crm") && principal.permissions.includes("crm_team");
  const teamMetrics = deskReports || team || callerWithTeamReport;
  const staff = teamMetrics ? await activeStaff(false, desk) : await Staff.find({ ...staffFilter, ...deskFilter(desk), _id: principal.id })
    .select("_id fullName email permissions archivedAt crmDesk crmTargets crmIndiaVoiceDeskphone crmIndiaVoiceAgentNumber crmIndiaVoiceSipUser crmIndiaVoiceExtension").lean();
  const roster = readCallingRoster();
  const teamTargetsOnly = callerWithTeamReport && roster.targetPolicies[principal.id]?.teamOnly === true;
  const aliases = await resolveAliases(roster.aliases);
  const schedule = staff.length ? currentSchedule(callingCycle(date.day, true)) : null;
  const eligible = new Map(callingStaff(staff, roster, date.day, aliases).map(agent => {
    const fraction = scheduledFraction(matchedSchedule(agent, schedule?.employees), date.day);
    return [String(agent._id), dailyCallingTarget(agent) * (fraction ?? 1)];
  }));
  const ids = staff.map(agent => agent._id);
  const [stats, bank, pending, followUps, shifts, bankAgents] = await Promise.all([
    progress(staff, date, new Date(), aliases, desk),
    deskReports ? null : dataBankCounts(teamBank ? null : asId(principal.id), undefined, desk),
    teamBank ? Lead.countDocuments({ ...deskFilter(desk), assignmentPending: true, ...contactable }) : null,
    teamMetrics ? countFollowUps(ids, date, new Date(), desk) : [],
    attendance.report(ids, date),
    teamBank && !teamMetrics ? Staff.find({ ...staffFilter, ...deskFilter(desk) }).select("_id fullName email").sort({ fullName: 1, _id: 1 }).lean() : null,
  ]);
  const due = new Map(followUps.map(row => [String(row._id), row]));
  const reportRow = agent => ({
    id: String(agent._id),
    name: agent.fullName || (deskReports ? "CRM agent" : agent.email),
    callTarget: eligible.get(String(agent._id)) ?? null,
    attendance: shifts.get(String(agent._id)) || null,
    overdue: due.get(String(agent._id))?.overdue || 0,
    ...stats.get(String(agent._id)),
  });
  const workspaceStaff = callerWithTeamReport ? staff.filter(agent => String(agent._id) === String(principal.id)) : staff;
  const bankRoster = teamBank && callerWithTeamReport ? staff : bankAgents;
  return {
    day: date.day,
    target: TARGET,
    owner,
    ...(desk && { desk }),
    bank: bank?.autoAvailable ?? null,
    dataBank: teamBank ? bank : null,
    myDataBank: teamBank ? null : bank,
    ...(bankRoster && { dataBankAgents: bankRoster.map(a => ({ id: String(a._id), name: a.fullName || a.email })) }),
    pending,
    ...(callerWithTeamReport && { teamReportAgents: staff.map(reportRow), teamTargetsOnly }),
    agents: workspaceStaff.map(agent => ({
      ...reportRow(agent),
      ...(!desk && agent.crmIndiaVoiceSipUser && (owner || !team) ? { indiaVoiceSipUser: agent.crmIndiaVoiceSipUser } : {}),
      ...(owner && !desk ? { indiaVoiceDeskphone: agent.crmIndiaVoiceDeskphone || "", indiaVoiceExtension: agent.crmIndiaVoiceExtension || "", indiaVoiceAgentNumber: agent.crmIndiaVoiceAgentNumber || "" } : {}),
    })),
  };
}

function countFollowUps(ids, date, now, desk = null) {
  return Lead.aggregate([
    { $match: { ...deskFilter(desk), assignedTo: { $in: ids }, status: "follow_up", followUpAt: { $type: "date" }, ...contactable } },
    { $group: { _id: "$assignedTo",
      overdue: { $sum: { $cond: [{ $lte: ["$followUpAt", now] }, 1, 0] } },
      laterToday: { $sum: { $cond: [{ $and: [{ $gt: ["$followUpAt", now] }, { $lt: ["$followUpAt", date.end] }] }, 1, 0] } },
    } },
  ]);
}

async function followUpReport(now = new Date()) {
  const date = dubaiDay(undefined, now);
  const staff = await activeStaff(false, null);
  const ids = staff.map(agent => agent._id);
  const [stats, followUps, dataBank] = await Promise.all([
    progress(staff, date, now),
    countFollowUps(ids, date, now),
    dataBankCounts(),
  ]);
  const due = new Map(followUps.map(row => [String(row._id), row]));
  return { day: date.day, checkedAt: now.toISOString(), dataBank, target: TARGET, agents: staff.map(agent => {
    const id = String(agent._id);
    const { verified, logged, connected, uniqueConnected, dialer, dialerMapped, providerReported } = stats.get(id);
    return { name: agent.fullName || "CRM caller", verified, logged, connected, uniqueConnected, dialer, dialerMapped, providerReported,
      remaining: Math.max(0, TARGET - uniqueConnected),
      overdue: due.get(id)?.overdue || 0, laterToday: due.get(id)?.laterToday || 0 };
  }) };
}

function searchFilter(value, fields = ["contactName", "name", "registrationName", "phone", "email", "leadId"], principal, privateContacts = privateContactsEnabled(principal)) {
  const keyword = clean(value, 80);
  if (!keyword) return {};
  const escaped = keyword.replace(/[.*+?^\u0024{}()|[\]\\]/g, "\\$&");
  const matches = fields.flatMap(key => {
    if (key !== "phone" || !privateContacts) return [{ [key]: { $regex: escaped, $options: "i" } }];
    const suffix = phoneSuffixSearch(keyword);
    return suffix ? [{ phone: { $regex: suffix } }] : [];
  });
  return matches.length ? { $or: matches } : { _id: { $in: [] } };
}

function leadFilter(principal, query, managedDesk) {
  if (managedDesk && !canManageSriLankaLeadData(principal, managedDesk)) throw new CrmError(403, "Lead data permission required for this desk.");
  const scope = managedDesk ? deskFilter(managedDesk) : staffScope(principal, query.scope, query.desk);
  if ((managedDesk || canViewTeam(principal, query.scope)) && query.agent) scope.assignedTo = asId(query.agent);
  const privatePhones = privateContactsEnabled(principal) || (!!managedDesk && principal.adminRole === "manager");
  return { $and: [scope, searchFilter(query.search, undefined, principal, privatePhones)] };
}

const pipelineStages = ["new", "follow_up", "worked", "qualified", "account_opened", "closed"];
const pipelineStage = { $switch: {
  branches: [
    { case: { $in: ["$lastOutcome", ["do_not_call", "number_not_in_use"]] }, then: "closed" },
    { case: { $eq: ["$status", "closed"] }, then: "closed" },
    { case: { $eq: ["$status", "follow_up"] }, then: "follow_up" },
    { case: { $eq: ["$accountOpened", true] }, then: "account_opened" },
    { case: { $or: [{ $eq: ["$status", "qualified"] }, { $eq: ["$lastOutcome", "qualified"] }] }, then: "qualified" },
    { case: { $eq: ["$status", "worked"] }, then: "worked" },
  ],
  default: "new",
} };
const boardSort = { followUpAt: 1, registeredAt: -1, createdAt: 1, _id: 1 };

async function leadBoard(filter) {
  const facets = { counts: [{ $group: { _id: "$stage", total: { $sum: 1 } } }] };
  for (const stage of pipelineStages) {
    facets[stage] = [{ $match: { stage } }, { $sort: boardSort }, { $limit: 4 }];
  }
  const [result] = await Lead.aggregate([{ $match: filter }, { $set: { stage: pipelineStage } }, { $facet: facets }]);
  const counts = new Map(result.counts.map(row => [row._id, row.total]));
  return { lanes: pipelineStages.map(stage => ({ stage, total: counts.get(stage) || 0, rows: result[stage].map(formatLead) })) };
}

async function listLeads(principal, query, managedDesk) {
  const page = pageNumber(query.page);
  const limit = 50;
  const filter = leadFilter(principal, query, managedDesk);
  if (query.view === "board" || query.view === "board_list") {
    filter.$and.push({ assignedTo: { $ne: null } });
    if (query.view === "board") return leadBoard(filter);
    if (query.stage) {
      if (!pipelineStages.includes(query.stage)) throw new CrmError(400, "Choose a lead stage.");
      filter.$and.push({ $expr: { $eq: [pipelineStage, query.stage] } });
    }
  }
  if (query.view === "queue" && query.queue === "fresh") filter.$and.push(unworkedFilter);
  if (query.view === "queue" && query.queue === "callbacks") filter.$and.push({ status: "follow_up" });
  if (typeof query.view === "string" && query.view.startsWith("outcome_")) {
    const outcome = query.view.slice("outcome_".length);
    if (!OUTCOMES.includes(outcome)) throw new CrmError(400, "Choose a valid call outcome.");
    filter.$and.push({ lastOutcome: outcome });
  }
  const list = {
    awaiting_outcome: awaitingRemarkFilter,
    with_remark: savedRemarkFilter,
    queue: { assignedTo: { $ne: null }, ...readyFilter(new Date()) },
    unassigned: unassignedFilter,
    pending_to_call: pendingCallFilter,
    follow_ups: { status: "follow_up" },
    interested: { lastOutcome: "qualified", status: { $ne: "closed" }, accountOpened: { $ne: true } },
    account_opened: { accountOpened: true },
    purchased: { source: PURCHASED_SOURCE },
    registrations: registeredLeadFilter,
    without_remark: { lastOutcome: { $in: [null, ""] } },
    number_not_in_use: { status: "closed", lastOutcome: "number_not_in_use" },
    do_not_call: { lastOutcome: "do_not_call" },
  };
  if (Object.hasOwn(list, query.view)) filter.$and.push(list[query.view]);
  const [rows, total] = await Promise.all([
    Lead.find(filter).sort({ status: 1, followUpAt: 1, registeredAt: -1, createdAt: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    Lead.countDocuments(filter),
  ]);
  return { rows: rows.map(formatLead), page, limit, total };
}

async function listClients(principal, query) {
  const page = pageNumber(query.page);
  const limit = 50;
  const [result] = await Lead.aggregate([
    { $match: leadFilter(principal, query) },
    { $lookup: {
      from: User.collection.name,
      let: { phone: "$phone", explicit: { $ifNull: ["$clientId", "$registrationUserId"] }, assignedAt: "$assignedAt" },
      pipeline: [
        { $match: { isVerified: true, $expr: { $or: [
          { $eq: ["$_id", "$$explicit"] },
          { $and: [
            { $eq: [{ $ifNull: ["$$explicit", null] }, null] },
            { $eq: ["$phone", "$$phone"] },
            { $ne: ["$$assignedAt", null] },
            { $gte: ["$createdAt", "$$assignedAt"] },
          ] },
        ] } } },
        { $project: { fullName: 1, isKycVerified: 1, createdAt: 1, emailVerifiedAt: 1 } },
        { $limit: 2 },
      ],
      as: "client",
    } },
    { $match: { "client.0": { $exists: true }, "client.1": { $exists: false } } },
    { $unwind: "$client" },
    { $sort: { "client.createdAt": -1, _id: 1 } },
    { $facet: { rows: [{ $skip: (page - 1) * limit }, { $limit: limit }], total: [{ $count: "count" }] } },
  ]);
  const accounts = result.rows.length ? await Account.find({
    user: { $in: result.rows.map(lead => lead.client._id) }, accountType: "LIVE",
  }).select("user accountNo").lean() : [];
  const deposits = accounts.length ? await Order.find({
    status: "SUCCESS",
    $or: [{ account: { $in: accounts.map(item => item._id) } }, { accountNo: { $in: accounts.map(item => String(item.accountNo)) } }],
  }).select("account accountNo").lean() : [];
  const depositedAccounts = new Set(deposits.flatMap(item => [String(item.account), String(item.accountNo)]));
  const depositors = new Set(accounts.filter(item => depositedAccounts.has(String(item._id)) || depositedAccounts.has(String(item.accountNo))).map(item => String(item.user)));
  const rows = result.rows.map(lead => ({
    ...formatLead(lead),
    client: { id: String(lead.client._id), name: lead.client.fullName, registeredAt: lead.client.createdAt,
      kycApproved: lead.client.isKycVerified === true, firstDeposit: depositors.has(String(lead.client._id)) },
  }));
  return { rows, total: result.total[0]?.count || 0, page, limit };
}

async function renameLead(principal, leadId, value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 150) throw new CrmError(400, "Enter a lead name of 1 to 150 characters.");
  const scope = principal.adminRole === "owner" ? {} : { ...deskFilter(deskOf(principal)), assignedTo: asId(principal.id) };
  const result = await Lead.updateOne({ _id: asId(leadId), ...scope }, { $set: { contactName: name } }, { runValidators: true });
  if (!result.matchedCount) throw new CrmError(404, "Lead not found.");
  return { name };
}

async function assignedLeadByPhone(principal, value) {
  const phone = identity.normalizePhone(clean(value, 50));
  if (!phone) throw new CrmError(400, "Enter a valid phone number with country code.");
  const lead = await Lead.findOne({ ...deskFilter(deskOf(principal)), phone, assignedTo: asId(principal.id) }).select("_id").lean();
  if (!lead) throw new CrmError(404, "This phone number is not assigned to you in CRM.");
  return String(lead._id);
}

async function setLeadEmail(principal, leadId, value) {
  const email = identity.normalizeEmail(value);
  if (!email) throw new CrmError(400, "Enter a valid lead email address.");
  const scope = principal.adminRole === "owner" ? {} : { ...deskFilter(deskOf(principal)), assignedTo: asId(principal.id) };
  const result = await Lead.updateOne({ _id: asId(leadId), ...scope }, { $set: { email } }, { runValidators: true });
  if (!result.matchedCount) throw new CrmError(404, "Lead not found.");
  return { email };
}

async function transferLead(principal, leadId, body, now = new Date(), session = null) {
  const desk = body?.desk;
  const allowed = desk === undefined ? canAssignCrm(principal) && !deskOf(principal) : canAssignSriLankaLeads(principal, desk);
  if (!allowed) throw new CrmError(403, "CRM assignment permission required.");
  const id = asId(leadId);
  const agent = asId(body?.agent);
  if (desk && !Object.hasOwn(body, "previous")) throw new CrmError(400, "Refresh the assignment first.");
  const previous = body?.previous == null ? null : asId(body.previous);
  if (String(previous) === String(agent)) throw new CrmError(400, "Choose a different agent.");
  if (desk) await lockSriLankaRecipients([agent], session);
  else {
    const eligible = await activeStaff(false, null);
    if (!eligible.some(staff => String(staff._id) === String(agent))) throw new CrmError(400, "Choose an active agent in this desk.");
  }
  const former = formerAgents([previous], agent);
  const available = { ...deskFilter(desk), _id: id, ...transferableLead };
  const updated = await Lead.updateOne({ ...available, assignedTo: previous,
    $or: [{ "dialRequest.state": { $ne: "pending" } }, { "dialRequest.startedAt": { $lt: new Date(+now - 45000) } }] },
    { $set: { assignedTo: agent, assignedAt: now, assignmentPending: false }, ...rememberAgents(former), $unset: { dialRequest: "" } }, { session });
  if (!updated.matchedCount && !await Lead.exists({ ...available, assignedTo: agent }).session(session)) {
    throw new CrmError(409, "The assignment changed or the lead is busy. Reopen it before transferring.");
  }
  if (updated.matchedCount) await invalidateAgents(former, session);
  return { assignedTo: String(agent), assignmentPending: false };
}

async function setReminder(principal, leadId, body, now = new Date()) {
  const followUpAt = parseTime(body?.followUpAt);
  if (!followUpAt || followUpAt <= now) throw new CrmError(400, "Choose a future reminder time.");
  const previous = body?.previous == null ? null : parseTime(body.previous);
  if (body?.previous != null && !previous) throw new CrmError(400, "Invalid previous reminder.");
  const scope = { ...deskFilter(deskOf(principal)), _id: asId(leadId), assignedTo: asId(principal.id), status: { $ne: "closed" },
    lastOutcome: { $nin: ["do_not_call", "number_not_in_use"] } };
  const result = await Lead.updateOne({ ...scope, followUpAt: previous },
    { $set: { status: "follow_up", followUpAt, reminderSetAt: now } });
  if (!result.matchedCount && !await Lead.exists({ ...scope, status: "follow_up", followUpAt })) {
    throw new CrmError(409, "The lead or reminder has changed. Reopen the lead to see its current details.");
  }
  return { status: "follow_up", followUpAt };
}

async function recordOutcome(principal, leadId, body, session) {
  const agent = asId(principal.id);
  const id = asId(leadId);
  const outcome = body?.outcome;
  if (!OUTCOMES.includes(outcome)) throw new CrmError(400, "Choose a call outcome.");
  assertRequestId(body.requestId);
  const rawCallback = clean(body.followUpAt, 40);
  const followUpAt = rawCallback ? parseTime(rawCallback) : null;
  if (REMINDER_OUTCOMES.has(outcome) && !followUpAt) throw new CrmError(400, "Choose a callback date and time.");
  if (rawCallback && (!followUpAt || CLOSED.has(outcome))) {
    throw new CrmError(400, "Choose a callback date for an open lead.");
  }
  const scope = outcome === "do_not_call" && principal.adminRole === "owner" ? {} :
    { ...deskFilter(deskOf(principal)), assignedTo: agent };
  const current = await Lead.findOne({ _id: id, ...scope }, null, { session }).select("lastOutcome assignedTo crmDesk").lean();
  if (!current) throw new CrmError(404, "Assigned lead not found.");
  if (current.lastOutcome === "do_not_call" && outcome !== "do_not_call") {
    throw new CrmError(409, "This lead is marked Do not call.");
  }
  if (current.lastOutcome === "number_not_in_use" && !["number_not_in_use", "do_not_call"].includes(outcome)) {
    throw new CrmError(409, "This lead is marked Number not in use.");
  }
  const key = "outcome:" + body.requestId;
  const recipient = principal.adminRole === "owner" ? current.assignedTo : agent;
  const fields = { kind: "outcome", agent, lead: id, occurredAt: new Date(), outcome, note: clean(body.note, 1500), followUpAt,
    ...(recipient ? { refillState: "pending", refillAgent: recipient,
      ...(isCountryDesk(current.crmDesk) && { refillDesk: current.crmDesk }) } : {}) };
  if (REMINDER_OUTCOMES.has(outcome) && followUpAt <= fields.occurredAt &&
      !await Call.exists({ eventKey: key, lead: id, agent, followUpAt, outcome })) {
    throw new CrmError(400, "Choose a future callback time in Dubai.");
  }
  if (!session) await ensureCrmIndexes(Call);
  let event;
  try {
    event = await Call.findOneAndUpdate({ eventKey: key }, { $setOnInsert: fields }, { upsert: true, new: true, session }).lean();
  } catch (error) {
    if (session || error.code !== 11000) throw error;
    event = await Call.findOne({ eventKey: key }).lean();
  }
  if (!event || String(event.agent) !== String(agent) || String(event.lead) !== String(id)) {
    throw new CrmError(409, "This call entry already belongs to another lead.");
  }
  if (event.outcome !== outcome || event.note !== fields.note || Number(event.followUpAt) !== Number(followUpAt)) {
    throw new CrmError(409, "This save request already recorded a different outcome.");
  }
  const leadUpdate = leadOutcomeUpdate(event);
  const updated = await Lead.updateOne({ ...leadUpdate.filter, ...scope }, leadUpdate.update, { session });
  if (event.outcome === "do_not_call" && updated?.matchedCount === 0) throw new CrmError(404, "Lead not found.");
  return { saved: true, status: leadUpdate.update.$set.status };
}

async function history(principal, id, scope, desk) {
  const lead = await Lead.findOne({ _id: asId(id), ...staffScope(principal, scope, desk) }).select("_id").lean();
  if (!lead) throw new CrmError(404, "Lead not found.");
  return Call.find({ lead: lead._id }).select("kind occurredAt outcome note followUpAt attempted connected talkSeconds hashmiExportStatus").sort({ occurredAt: -1 }).limit(50).lean();
}

module.exports = { transferableLead, activeStaff, lockSriLankaRecipients, unassignedFilter, bankFilter, availableBank, formatLead, TARGET, CrmError, staffFilter, hashmiAgentPattern, contactable, asId, assertRequestId, dubaiDay, staffScope, pageNumber, searchFilter, ensureCrmIndexes, insertNew, importLeads, importOutcomes, syncRegisteredLeads,
  reconcileAttemptedLeads, distribute, overview, teamDataBanks, dataBankCounts, followUpReport, listLeads, listClients, renameLead, setLeadEmail, transferLead, setReminder, importLeadEmails, assignedLeadByPhone, recordOutcome, history, planAssignments };

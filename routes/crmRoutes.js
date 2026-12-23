const express = require("express");
const multer = require("multer");
const auth = require("../middleware/authMiddleware");
const access = require("../middleware/accessControl");
const crm = require("../services/crm.service");
const mondusImport = require("../services/mondusImport");
const { exportIndiaLeads } = require("../services/crmIndiaExport.service");
const { removalSummary, removeIndiaLeads, restoreIndiaLeads } = require("../services/crmIndiaRemoval.service");
const clientAssignments = require("../services/crmClientAssignment");
const refills = require("../services/crmOutcomeRefill.service");
const referrals = require("../services/crmIbClients.service");
const dialer = require("../services/crmDial.service");
const mobile = require("../services/crmMobile.service");
const { privateContactsEnabled } = require("../services/crmContactPrivacy");
const indiaVoice = require("../services/crmIndiaVoice.service");
const { AUDIO_LIMIT, createCrmAssistant } = require("../services/crmAssistant.service");

const callPay = require("../services/crmCallPay.service");
const { callingPeriod, clearCallingReports } = require("../services/crmCallingPeriod.service");
const { salesTargets, clearSalesReports } = require("../services/crmSalesTargets.service");
const ibWallet = require("../services/crmIbWallet.service");
const batches = require("../services/crmDistribution.service");
const countryDesk = require("../services/crmCountryDesk.service");
const voigerReports = require("../services/crmVoigerReports.service");
const { countryDesks, deskOf, canAssignSriLankaLeads, canManageSriLankaLeadData } = require("../services/crmDeskScope");
const { canManageLeadData, canAssignCrm } = require("../services/adminPolicy");
const leadDataAccess = (req, res, next) => !deskOf(req.principal) && canManageLeadData(req.principal) ? next() : res.sendStatus(403);
const router = express.Router();
const assistant = createCrmAssistant();
const uploadQuestion = multer({ storage: multer.memoryStorage(), limits: { fileSize: AUDIO_LIMIT, files: 1, fields: 0 } }).single("audio");
const uploadCountryBatch = multer({ limits: { fields: 3, files: 0, fieldSize: 512_000 } }).none();

const run = handler => async (req, res, next) => {
  try { await handler(req, res); }
  catch (error) {
    if (error instanceof crm.CrmError) return res.status(error.status).json({ message: error.message });
    next(error);
  }
};

const indiaVoiceReport = run(async (req, res) => {
  if (!indiaVoice.reportAuthorized(req.query.key)) return res.sendStatus(404);
  await indiaVoice.recordReport(req.method === "GET" ? req.query : req.body);
  res.sendStatus(200);
});
router.get("/9ance/report", indiaVoiceReport);
router.post("/9ance/report", express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 64 }), indiaVoiceReport);

router.use(auth, access.principal, access.admin);
router.use("/owner/channels", require("./crmOwnerChannels"));
router.use("/inbox", require("./crmInboxRoutes").router);

router.post("/assistant", run(async (req, res) => res.json(await assistant.ask(req.body?.question))));
router.post("/assistant/transcribe", (req, res, next) => uploadQuestion(req, res, error => {
  if (error) return res.status(400).json({ message: "Record a short voice question or type it instead." });
  next();
}), run(async (req, res) => res.json(await assistant.transcribe(req.file))));

router.get("/overview", run(async (req, res) => {
  const report = await crm.overview(req.principal, req.query.day, req.query.scope, req.query.desk);
  res.set("Cache-Control", "no-store").json({ ...report, indiaVoiceConfigured: indiaVoice.configured(),
    privateContacts: privateContactsEnabled(req.principal) });
}));
router.get("/calling-period", run(async (req, res) => {
  res.set("Cache-Control", "no-store").json(await callingPeriod(req.principal, req.query.from, req.query.through, req.query.period, req.query.desk));
}));
router.get("/sales-targets", run(async (req, res) => {
  res.set("Cache-Control", "private, no-store").json(await salesTargets(req.principal, req.query.day, req.query.desk));
}));
router.get("/client-financials", require("../controllers/clientFinancials").staffFinancials);
const ibReports = require("../controllers/adminIbFunding");
router.get("/my-ib/funding", run(ibReports.scopedIbFunding));
router.get("/ib-reports", run(ibReports.reportDirectory));
router.get("/ib-reports/:ibId/funding", run(ibReports.scopedIbFunding));
router.get("/ib-reports/:ibId/clients/:clientId/balances/:login", require("../controllers/ibClientBalance").ibClientBalance);
router.get("/ib-clients/:clientId/balances/:login", require("../controllers/ibClientBalance").ibClientBalance);
router.get("/leads", run(async (req, res) => {
  if (req.query.view === "ib_clients") {
    res.set("Cache-Control", "no-store");
    return res.json(await referrals.listIbClients(req.principal, req.query));
  }
  const read = req.query.view === "clients" ? crm.listClients : crm.listLeads;
  res.set("Cache-Control", "no-store").json(await read(req.principal, req.query));
}));
router.get("/leads/:id/history", run(async (req, res) => res.json(await crm.history(req.principal, req.params.id, req.query.scope, req.query.desk))));

router.get("/data-banks", access.owner, run(async (_req, res) => res.json(await crm.teamDataBanks())));

for (const [desk, { slug, name }] of Object.entries(countryDesks)) {
  const path = "/" + slug;
  const dataAccess = (req, res, next) => canManageSriLankaLeadData(req.principal, desk) ? next() : access.owner(req, res, next);
  router.get(path, dataAccess, run(async (req, res) => {
    const owner = req.principal.adminRole === "owner";
    const [agents, leads, available] = await Promise.all([
      countryDesk.deskAgents(desk, { includeOtherDesks: owner }),
      crm.listLeads(req.principal, { desk, page: req.query.page, search: req.query.search }, owner ? undefined : desk),
      countryDesk.availableDeskLeads(desk),
    ]);
    res.json({ agents, leads, available });
  }));

  router.put(path + "/agents/:id", access.owner, run(async (req, res) => {
    const result = await countryDesk.moveToDesk(req.params.id, desk);
    clearCallingReports();
    clearSalesReports();
    req.auditEvent = "crm:" + slug + "-desk-assigned";
    req.auditDetails = { agent: req.params.id, released: result.released };
    let queueReady = false;
    try {
      await crm.distribute(desk);
      queueReady = true;
    } catch {
      console.warn(name + " CRM queue refresh pending");
    }
    res.json({ ...result, queueReady });
  }));

  router.post(path + "/import", dataAccess, uploadCountryBatch, run(async (req, res) => {
    const owner = req.principal.adminRole === "owner";
    if (!owner && req.body?.agent !== "bank") throw new crm.CrmError(400, "Import leads into the " + name + " Data Bank, then choose recipients in Bulk assign leads.");
    let rows = req.body?.rows;
    if (typeof rows === "string") {
      try { rows = JSON.parse(rows); }
      catch { throw new crm.CrmError(400, "The " + name + " lead batch could not be read."); }
    }
    const agent = req.body?.agent === "bank" ? null : req.body?.agent;
    const result = await countryDesk.importDeskLeads(desk, agent, rows, req.body?.source, { moveIndiaLeads: owner });
    req.auditEvent = "crm:" + slug + "-leads-imported";
    req.auditDetails = { agent, imported: result.imported, moved: result.moved, duplicates: result.duplicates, otherDesk: result.otherDesk };
    res.json(result);
  }));

  router.post(path + "/distribute", dataAccess, run(async (req, res) => {
    const result = await refills.distributeWithRefills(desk);
    req.auditEvent = "crm:" + slug + "-leads-distributed";
    req.auditDetails = { assigned: result.assigned };
    res.json(result);
  }));
}

router.post("/voiger/dial-number", run(async (req, res) => {
  if (privateContactsEnabled(req.principal)) throw new crm.CrmError(503, "Private Voiger calling is awaiting provider setup.");
  const { phone } = await countryDesk.dialableVoigerLead(req.principal, req.body?.leadId);
  const dial = await voigerReports.prepareDial(req.principal.id, crm.asId(req.body.leadId), phone);
  res.set("Cache-Control", "private, no-store").json(dial);
}));

router.patch("/leads/:id/mobile", run(async (req, res) => {
  const result = await mobile.updateLeadMobile(req.principal, req.params.id, req.body, res.get("X-Request-Id"));
  req.auditRecorded = true;
  res.json(result);
}));

router.patch("/leads/:id/name", run(async (req, res) => {
  const result = await crm.renameLead(req.principal, req.params.id, req.body?.name);
  req.auditEvent = "crm:lead-name-edited";
  req.auditDetails = { leadId: req.params.id, changedFields: ["name"] };
  res.json(result);
}));

router.get("/mondus-records", access.owner, run(async (req, res) => {
  res.set("Cache-Control", "no-store").json(await mondusImport.report(req.query.after, req.query.category));
}));
router.post("/mondus-records", access.owner, run(async (req, res) => {
  const result = await mondusImport.saveRows(req.body?.rows);
  req.auditEvent = "crm:mondus-import";
  req.auditDetails = result;
  res.json(result);
}));

// POST, because the audit log records writes only and every bulk copy of contacts must be logged.
router.post("/india-export", access.owner, run(async (req, res) => {
  const result = await exportIndiaLeads(req.body?.after);
  req.auditEvent = "crm:india-leads-exported";
  res.set("Cache-Control", "no-store").json(result);
}));
router.get("/india-removal", access.owner, run(async (req, res) => {
  res.set("Cache-Control", "no-store").json(await removalSummary());
}));
router.post("/india-removal", access.owner, run(async (req, res) => {
  const result = await removeIndiaLeads(req.body);
  req.auditEvent = "crm:india-leads-removed";
  req.auditDetails = { leads: result.moved };
  res.json(result);
}));
router.post("/india-removal/restore", access.owner, run(async (req, res) => {
  const result = await restoreIndiaLeads(req.body);
  req.auditEvent = "crm:india-leads-restored";
  req.auditDetails = { leads: result.moved };
  res.json(result);
}));

router.post("/import", leadDataAccess, run(async (req, res) => {
  const summary = await crm.importLeads(req.body?.rows, req.body?.reserve === true);
  req.auditEvent = "crm:import";
  req.auditDetails = { imported: summary.imported, duplicate: summary.duplicates, rejected: summary.rejected.length };
  res.json(summary);
}));

router.patch("/leads/:id/email", run(async (req, res) => {
  const result = await crm.setLeadEmail(req.principal, req.params.id, req.body?.email);
  req.auditEvent = "crm:lead-email-edited";
  req.auditDetails = { leadId: req.params.id, changedFields: ["email"] };
  res.json(result);
}));

router.post("/import/emails", leadDataAccess, run(async (req, res) => {
  const result = await crm.importLeadEmails(req.body?.rows);
  req.auditEvent = "crm:email-import";
  req.auditDetails = { emailsAdded: result.emailsAdded, rejected: result.rejected.length };
  res.json(result);
}));
router.post("/import/outcomes", access.owner, run(async (req, res) => {
  const summary = await crm.importOutcomes(req.body?.rows);
  req.auditEvent = "crm:import-outcomes";
  req.auditDetails = { imported: summary.imported, duplicate: summary.duplicates, rejected: summary.rejected.length };
  res.json(summary);
}));
router.post("/session/activity", run(async (req, res) => {
  const { audience, issueCrmSession } = require("../services/crmSession");
  if (req.user.aud !== audience) return res.sendStatus(401);
  // A batched activity signal may only shorten the renewal, never extend it beyond 30 minutes.
  const idle = req.body?.idleSeconds ?? 0;
  if (!Number.isInteger(idle) || idle < 0 || idle >= 1800) return res.sendStatus(400);
  const session = issueCrmSession(req.principal.id, req.principal.email, req.user.version, req.user.iat, Math.floor(Date.now() / 1000) - idle);
  if (req.principal.adminRole === "manager" && req.principal.permissions.includes("crm")) {
    require("../services/crmAttendance.service").recordExpiry(req.principal.id, req.user.version, new Date(session.expiresAt * 1000));
  }
  res.set("Cache-Control", "no-store").json(session);
}));
router.post("/attendance/session", run(async (req, res) => {
  if (req.principal.adminRole !== "manager" || !req.principal.permissions?.includes("crm")) throw new crm.CrmError(403, "CRM agent access required.");
  await require("../services/crmAttendance.service").checkIn(req.principal.id, req.user.version, new Date(req.user.iat * 1000), new Date(req.user.exp * 1000));
  res.json({ checkedIn: true });
}));
router.post("/check-out", run(async (req, res) => {
  if (req.principal.adminRole !== "manager" || !req.principal.permissions?.includes("crm")) throw new crm.CrmError(403, "CRM agent access required.");
  await require("../services/crmAttendance.service").checkOut(req.principal.id, req.user);
  req.auditEvent = "crm:check-out";
  res.json({ checkedOut: true });
}));
router.get("/call-pay/month", access.owner, run(async (req, res) => {
  res.set("Cache-Control", "no-store").json(await callPay.monthly(req.query.month));
}));
router.get("/call-pay", access.owner, run(async (req, res) => {
  res.set("Cache-Control", "no-store").json(await callPay.daily(req.query.day));
}));
router.post("/team/:id/call-pay-rate", access.owner, run(async (req, res) => {
  const result = await callPay.saveRate(req.params.id, req.body);
  req.auditEvent = "crm:daily-pay-rate";
  req.auditDetails = { agent: req.params.id, effectiveFrom: req.body.effectiveFrom };
  res.json(result);
}));
const requestedAssignmentDesk = req => ["GET", "HEAD"].includes(req.method) ? req.query?.desk : req.body?.desk;
const distributionAccess = (req, res, next) => canAssignSriLankaLeads(req.principal, requestedAssignmentDesk(req)) ? next() : leadDataAccess(req, res, next);
router.get("/distributions/sources", distributionAccess, run(async (req, res) => {
  res.json(await batches.sources(batches.distributionDesk(req.principal, req.query.desk)));
}));
router.get("/distributions/options", distributionAccess, run(async (req, res) => {
  const desk = batches.distributionDesk(req.principal, req.query.desk);
  const [sources, staff] = await Promise.all([batches.sources(desk), batches.distributionStaff(desk)]);
  res.json({ sources, limits: batches.limits, ...(desk && { desk }), agents: staff.map(a => ({ id: String(a._id), name: a.fullName || a.email })) });
}));
router.post("/distributions", distributionAccess, run(async (req, res) => {
  const result = await batches.assign(req.principal, req.body);
  req.auditEvent = "crm:lead-distribution";
  req.auditDetails = { assigned: result.assigned, requested: req.body.quantity, desk: batches.distributionDesk(req.principal, req.body.desk) || "india" };
  res.json(result);
}));
router.post("/distribute", run(async (req, res) => {
  const desk = deskOf(req.principal);
  if (desk) {
    await crm.distribute(desk);
    return res.json({ ready: true });
  }
  const result = await refills.distributeWithRefills();
  res.json(canManageLeadData(req.principal) ? result : { ready: true });
}));
router.patch("/team/:id/ib", access.owner, run(async (req, res) => {
  await referrals.linkIb(req.params.id, req.body?.code);
  req.auditEvent = "crm:ib-linked";
  req.auditDetails = { agent: req.params.id };
  res.json({ saved: true });
}));
router.get("/my-ib", run(async (req, res) => {
  if (req.principal.adminRole !== "manager" || !req.principal.permissions?.includes("crm")) throw new crm.CrmError(403, "Use your CRM agent account.");
  res.json(await ibWallet.overview(req.principal.id));
}));
router.post("/my-ib/transfers", run(async (req, res) => {
  const receipt = await ibWallet.transfer(req.principal, req.body);
  req.auditEvent = "crm:own-ib-transfer";
  req.auditDetails = { reference: receipt.reference, state: receipt.state };
  res.status(receipt.state === "completed" ? 200 : 202).json(receipt);
}));
router.get("/team/:id/ib-wallet", access.owner, run(async (req, res) => {
  const info = await ibWallet.overview(req.params.id);
  res.json({ belongsToAgent: info.belongsToAgent, enabled: !!info.enabled });
}));
router.patch("/team/:id/ib-wallet", access.owner, run(async (req, res) => {
  await ibWallet.configure(req.params.id, req.body?.enabled);
  req.auditEvent = "crm:ib-wallet-permission";
  req.auditDetails = { agent: req.params.id, enabled: req.body.enabled };
  res.json({ saved: true });
}));
router.patch("/team/:id/9ance", access.crmStaff, run(async (req, res) => {
  await indiaVoice.setAgent(req.params.id, req.body, { actor: req.principal });
  req.auditEvent = "crm:9ance-agent-mapped";
  req.auditDetails = { agent: req.params.id };
  res.json({ saved: true });
}));
const assignmentAccess = (req, res, next) => !deskOf(req.principal) && canAssignCrm(req.principal) ? next() : res.sendStatus(403);
const leadAssignmentAccess = (req, res, next) => {
  const desk = requestedAssignmentDesk(req);
  if (desk === undefined) return assignmentAccess(req, res, next);
  return canAssignSriLankaLeads(req.principal, desk) ? next() : res.sendStatus(403);
};
router.get("/lead-assignments", leadAssignmentAccess, run(async (req, res) => res.json(await clientAssignments.listLeads(req.query, req.query.desk, req.principal))));
router.get("/client-assignments", assignmentAccess, run(async (req, res) => res.json(await clientAssignments.options(req.query.ids))));
router.get("/my-assigned-users", run(async (req, res) => res.json(await clientAssignments.mine(req.principal, req.query))));
router.patch("/my-assigned-users/:id/mobile", run(async (req, res) => {
  const result = await mobile.addAssignedUserMobile(req.principal, req.params.id, req.body?.phone, res.get("X-Request-Id"));
  req.auditRecorded = true;
  res.json(result);
}));
router.patch("/client-assignments/:id", assignmentAccess, run(async (req, res) => {
  const result = await clientAssignments.assign(req.params.id, req.body);
  req.auditEvent = "crm:client-assigned";
  req.auditDetails = { clientId: req.params.id, agent: result.assignedTo };
  res.json(result);
}));
router.patch("/leads/:id/assignment", leadAssignmentAccess, run(async (req, res) => {
  const result = await clientAssignments.transfer(req.principal, req.params.id, req.body);
  req.auditEvent = "crm:lead-transferred";
  req.auditDetails = { leadId: req.params.id, agent: result.assignedTo, ...(req.body.desk && { desk: req.body.desk }) };
  res.json(result);
}));
router.patch("/leads/:id/reminder", run(async (req, res) => {
  const result = await crm.setReminder(req.principal, req.params.id, req.body);
  req.auditEvent = "crm:reminder-set";
  req.auditDetails = { leadId: req.params.id };
  res.json(result);
}));
router.post("/leads/:id/outcome", run(async (req, res) => {
  const result = await refills.saveOutcome(req.principal, req.params.id, req.body);
  if (req.body.outcome === "do_not_call") {
    req.auditEvent = "crm:do-not-call";
    req.auditDetails = { leadId: req.params.id };
  }
  res.json(result);
}));
router.post("/browser-dial", run(async (req, res) => {
  const { leadId, phone, requestId, sipUser } = req.body || {};
  if (typeof sipUser !== "string" || !sipUser || Boolean(leadId) === Boolean(phone)) {
    throw new crm.CrmError(400, "Enter a number or select a lead, then connect your headset.");
  }
  const result = leadId ? await dialer.dial(req.principal, leadId, requestId, sipUser)
    : await dialer.dialNumber(req.principal, phone, requestId, sipUser);
  res.set("Cache-Control", "no-store").json(result);
}));
router.post("/browser-dial/attempt", run(async (req, res) => {
  if (privateContactsEnabled(req.principal)) throw new crm.CrmError(403, "Call from an assigned CRM record.");
  await dialer.markBrowserAttempt(req.principal, req.body?.phone, req.body?.requestId);
  res.sendStatus(204);
}));
router.post("/browser-dial/end", run(async (req, res) => {
  if (privateContactsEnabled(req.principal)) throw new crm.CrmError(403, "Call from an assigned CRM record.");
  await dialer.endBrowserDial(req.principal, req.body?.phone, req.body?.requestId, req.body?.disposition);
  res.sendStatus(204);
}));
router.post("/leads/:id/dial", run(async (req, res) => {
  res.json(await dialer.dial(req.principal, req.params.id, req.body?.requestId));
}));
router.post("/dial-by-number", run(async (req, res) => {
  if (privateContactsEnabled(req.principal)) throw new crm.CrmError(403, "Call from an assigned CRM record.");
  const lead = await crm.assignedLeadByPhone(req.principal, req.body?.phone);
  res.json(await dialer.dial(req.principal, lead, req.body?.requestId));
}));

module.exports = router;

const assert = require("node:assert/strict");
const test = require("node:test");
const indiaVoice = require("../services/crmIndiaVoice.service");
const { dial } = require("../services/crmDial.service");
const Staff = require("../models/AdminAccount");
const Lead = require("../models/CrmLead");
const Call = require("../models/CrmCall");

const id = "111111111111111111111111";
const lead = "222222222222222222222222";
const key = "198e1ff4-df44-4044-a322-11f8786ec761";
const staff = { crmIndiaVoiceDeskphone: "*12345", crmIndiaVoiceAgentNumber: "+919876543210" };
const query = value => ({ select() { return this; }, lean: async () => value });

test("9ance mapping replaces a retired ID and still rejects duplicate lines", async () => {
  const model = { collection: { createIndex: async () => {} },
    updateOne: async (filter, update) => { assert.equal(filter.crmHashmiAgentId, undefined); assert.equal(update.$unset.crmHashmiAgentId, ""); return { matchedCount: 1 }; } };
  await indiaVoice.setAgent(id, { deskphone: "*12345", agentNumber: staff.crmIndiaVoiceAgentNumber }, { staff: model });
  model.updateOne = async () => { throw Object.assign(new Error(), { code: 11000 }); };
  await assert.rejects(indiaVoice.setAgent(id, { deskphone: "*12345", agentNumber: staff.crmIndiaVoiceAgentNumber }, { staff: model }), { status: 409 });
  await assert.rejects(indiaVoice.setAgent(id, { deskphone: "xyz", agentNumber: "" }, { staff: model }), { status: 400 });
});

test("IndiaVoice uses Basic auth, an assigned deskphone and the selected client only; an unknown body is not accepted", async () => {
  const config = { BDFX_INDIAVOICE_API_USERNAME: "fixture", BDFX_INDIAVOICE_API_PASSWORD: "fixture" };
  let response = { status: "success", CallSid: "call-1" };
  const transport = async (url, options) => {
    assert.equal(url, "https://indiavoice.rpdigitalphone.com/api_v3/click_to_call_v2");
    assert.equal(options.params.calling_party_a, "09876543210");
    assert.equal(options.params.calling_party_b, "12025550101");
    assert.equal(options.params.deskphone, "*12345");
    assert.equal(options.auth.username, "fixture");
    assert.equal(options.maxRedirects, 0);
    return { data: response };
  };
  const request = () => indiaVoice.requestCall("+12025550101", staff, transport, config);
  assert.deepEqual(await request(), { state: "accepted", callId: "call-1" });
  response = { type: "success", campid: "campaign-1" };
  assert.deepEqual(await request(), { state: "accepted" });
  response = { type: "error", message: "Agent on break" };
  assert.deepEqual(await request(), { state: "rejected" });
  response = { type: "success", status: "rejected" };
  assert.deepEqual(await request(), { state: "rejected" });
  response = "<html>Sign in</html>";
  assert.deepEqual(await request(), { state: "unconfirmed" });
});

test("IndiaVoice keeps international agent and customer numbers distinct", async () => {
  const config = { BDFX_INDIAVOICE_API_USERNAME: "fixture", BDFX_INDIAVOICE_API_PASSWORD: "fixture" };
  await indiaVoice.requestCall("+919876543210", { ...staff, crmIndiaVoiceAgentNumber: "+12025550101" }, async (_url, { params }) => {
    assert.equal(params.calling_party_a, "12025550101");
    assert.equal(params.calling_party_b, "919876543210");
    return { data: { type: "success" } };
  }, config);
});

test("9ance uses the shared assigned-lead lock, returns prior requests and never falls through to Hashmi", async t => {
  t.mock.method(Staff, "findOne", () => query(staff));
  t.mock.method(indiaVoice, "configured", () => true);
  const reserve = t.mock.method(Lead, "findOneAndUpdate", (filter, change) => {
    assert.equal(String(filter.assignedTo), id);
    assert.equal(filter.status.$ne, "closed");
    assert.equal(change.$set.dialRequest.provider, "9ance");
    return { lean: async () => ({ phone: "+12025550101" }) };
  });
  t.mock.method(Lead, "updateOne", async () => {});
  const send = t.mock.method(indiaVoice, "requestCall", async () => ({ state: "accepted", callId: "call-2" }));
  await dial({ id }, lead, key);
  reserve.mock.mockImplementation(() => ({ lean: async () => null }));
  t.mock.method(Lead, "findOne", () => query({ dialRequest: { provider: "9ance", key, state: "accepted" } }));
  assert.deepEqual(await dial({ id }, lead, key), { provider: "9ance", state: "accepted", mode: "live" });
  assert.equal(send.mock.callCount(), 1);
});

test("9ance records a final customer leg for the matched agent and lead, using a provider-scoped event ID", async t => {
  const report = { type: "call_report", StartTime: "2026-11-18 10:00:00", EndTime: "2026-11-18 10:01:00",
    LegB_Start_time: "2026-11-18 10:00:05", LegB_Picked_time: "2026-11-18 10:00:15", TalkDuration: "41",
    SourceNumber: "09876543210", DestinationNumber: "09987654321", CallSid: "fixture-1" };
  t.mock.method(Staff, "findOne", filter => { assert.equal(filter.crmIndiaVoiceAgentNumber, staff.crmIndiaVoiceAgentNumber); return query({ _id: id }); });
  t.mock.method(Lead, "findOne", filter => { assert.equal(filter.assignedTo, id); assert.equal(filter.phone, "+919987654321"); return query({ _id: lead }); });
  t.mock.method(Call.collection, "createIndex", async () => {});
  const insert = t.mock.method(Call, "updateOne", async (filter, update) => {
    assert.equal(filter.eventKey, "indiavoice:fixture-1");
    assert.equal(update.$setOnInsert.kind, "indiavoice");
    assert.equal(update.$max.talkSeconds, 41);
    assert.equal(update.$max.connected, true);
    assert.equal(update.$setOnInsert.occurredAt.toISOString(), "2026-11-18T04:30:00.000Z");
  });
  t.mock.method(Lead, "updateOne", async () => {});
  assert.equal(await indiaVoice.recordReport({ ...report, type: "live_call" }, "+05:30"), false);
  assert.equal(await indiaVoice.recordReport(report, ""), false);
  assert.equal(await indiaVoice.recordReport({ ...report, LegB_Start_time: "", LegB_Picked_time: "" }, "+05:30"), false);
  assert.equal(await indiaVoice.recordReport(report, "+05:30"), true);
  assert.equal(insert.mock.callCount(), 1);
  t.mock.method(Lead, "findOne", () => query(null));
  assert.equal(await indiaVoice.recordReport(report, "+05:30"), true);
  assert.equal(insert.mock.calls[1].arguments[1].$set.lead, undefined);
  assert.equal(insert.mock.calls[1].arguments[1].$set.customerAnsweredAt.toISOString(), "2026-11-18T04:30:15.000Z");
  for (const value of ["wrong", undefined, ["x"]]) assert.equal(indiaVoice.reportAuthorized(value, "a".repeat(32)), false);
  assert.equal(indiaVoice.reportAuthorized("a".repeat(32), "a".repeat(32)), true);
});

test("CRM headset authorizes one assigned destination without sending a server-side call", async t => {
  const sipUser = "test-agent";
  t.mock.method(Staff, "findOne", () => query({ ...staff, crmIndiaVoiceSipUser: sipUser }));
  t.mock.method(indiaVoice, "configured", () => true);
  t.mock.method(indiaVoice, "requestCall", () => assert.fail("must not place a callback"));
  t.mock.method(Lead, "findOneAndUpdate", filter => {
    assert.equal(String(filter.assignedTo), id);
    assert.equal(filter.lastOutcome.$ne, "do_not_call");
    assert.equal(filter.status.$ne, "closed");
    return query({ phone: "+12025550101" });
  });
  await assert.rejects(dial({ id }, lead, key), { status: 409 });
  await assert.rejects(dial({ id }, lead, key, "other-agent"), { status: 409 });
  assert.deepEqual(await dial({ id }, lead, key, sipUser), { phone: "+12025550101" });
  Lead.findOneAndUpdate.mock.mockImplementation(() => query(null));
  t.mock.method(Lead, "findOne", () => query({ dialRequest: { key, state: "pending" } }));
  await assert.rejects(dial({ id }, lead, key, sipUser), { status: 409 });
  Lead.findOne.mock.mockImplementation(() => query(null));
  await assert.rejects(dial({ id }, lead, key, sipUser), { status: 404 });
});


test("a retired agent ID alone cannot initiate a call or reserve a lead", async t => {
  t.mock.method(Staff, "findOne", () => query({ crmHashmiAgentId: "12345" }));
  t.mock.method(Lead, "findOneAndUpdate", () => assert.fail("pending line reserved lead"));
  await assert.rejects(dial({ id }, lead, key), { status: 409, message: /9ance line pending/ });
});

test("private 9ance calling accepts only an assigned CRM record and keeps the destination server-side", async t => {
  const previous = process.env.BDFX_CRM_PRIVATE_CONTACTS;
  process.env.BDFX_CRM_PRIVATE_CONTACTS = "true";
  t.after(() => { if (previous === undefined) delete process.env.BDFX_CRM_PRIVATE_CONTACTS; else process.env.BDFX_CRM_PRIVATE_CONTACTS = previous; });
  const { dialNumber } = require("../services/crmDial.service");
  const actor = { id, adminRole: "manager", permissions: ["crm"] };
  const destination = "+12025550173";
  const mapped = { ...staff, crmIndiaVoiceSipUser: "fixture-line" };
  t.mock.method(Staff, "findOne", () => query(mapped));
  t.mock.method(indiaVoice, "configured", () => true);
  const call = t.mock.method(indiaVoice, "requestCall", async (phone, agent) => {
    assert.equal(phone, destination);
    assert.deepEqual(agent, mapped);
    return { state: "accepted", callId: "test-call" };
  });
  const reserve = t.mock.method(Lead, "findOneAndUpdate", filter => {
    assert.equal(String(filter._id), lead);
    assert.equal(String(filter.assignedTo), id);
    assert.equal(filter.assignmentPending.$ne, true);
    assert.equal(filter.status.$ne, "closed");
    assert.deepEqual(filter.lastOutcome.$nin, ["do_not_call", "number_not_in_use"]);
    assert.match(destination, filter.phone.$regex);
    assert.doesNotMatch("+971501234567", filter.phone.$regex);
    return query({ phone: destination });
  });
  t.mock.method(Lead, "updateOne", async (filter, update) => {
    assert.equal(String(filter.assignedTo), id);
    assert.equal(filter["dialRequest.key"], key);
    assert.equal(update.$set["dialRequest.callId"], "test-call");
  });
  await assert.rejects(dialNumber(actor, destination, key, mapped.crmIndiaVoiceSipUser), { status: 403 });
  await assert.rejects(dial(actor, lead, key, mapped.crmIndiaVoiceSipUser), { status: 403 });
  await assert.rejects(dial({ ...actor, permissions: ["crm_view"] }, lead, key), { status: 403 });
  await assert.rejects(dial({ ...actor, crmDesk: "sri_lanka" }, lead, key), { status: 409 });
  assert.equal(reserve.mock.callCount(), 0);
  assert.deepEqual(await dial(actor, lead, key), { state: "accepted", mode: "live", provider: "9ance" });
  reserve.mock.mockImplementation(() => query(null));
  const current = t.mock.method(Lead, "findOne", () => query(null));
  await assert.rejects(dial(actor, lead, key), { status: 404 });
  current.mock.mockImplementation(() => query({ phone: destination, dialRequest: { key, state: "accepted", provider: "9ance" } }));
  assert.deepEqual(await dial(actor, lead, key), { state: "accepted", mode: "live", provider: "9ance" });
  assert.equal(call.mock.callCount(), 1);
});

test("India dial pad supplies the national dialing code and respects explicit country codes", async t => {
  const { dialNumber } = require("../services/crmDial.service");
  const sip = "fixture-line";
  t.mock.method(Staff, "findOne", () => query({ ...staff, crmIndiaVoiceSipUser: sip }));
  t.mock.method(indiaVoice, "configured", () => true);
  t.mock.method(indiaVoice, "requestCall", () => assert.fail("browser dialing must not send a callback"));
  const selected = [];
  t.mock.method(Lead, "findOneAndUpdate", filter => {
    selected.push(filter.phone);
    return query({ phone: filter.phone });
  });
  const mobile = "+916777612345", international = "+6777612345";
  const enter = value => dialNumber({ id }, value, key, sip);
  assert.deepEqual(await enter("67776 12345"), { phone: mobile });
  assert.deepEqual(await enter("0 (67776) 12345"), { phone: mobile });
  assert.deepEqual(await enter("+91 67776 12345"), { phone: mobile });
  assert.deepEqual(await enter("+677 7612345"), { phone: international });
  assert.deepEqual(await enter("00677 7612345"), { phone: international });
  await assert.rejects(enter("677761234x"), { status: 400 });
  assert.deepEqual(selected, [mobile, mobile, mobile, international, international]);
});

test("CRM dial pad claims a new or distributable number and reserves the call in the same write", async t => {
  const { dialNumber, endBrowserDial } = require("../services/crmDial.service");
  const User = require("../models/User");
  const phone = "+12025550101", sip = "fixture-line", other = "333333333333333333333333";
  t.mock.method(Staff, "findOne", () => query({ ...staff, crmIndiaVoiceSipUser: sip }));
  t.mock.method(indiaVoice, "configured", () => true);
  t.mock.method(indiaVoice, "requestCall", () => assert.fail("browser dialing must not send a callback"));
  t.mock.method(Lead.collection, "createIndex", async () => {});
  let record = null, protectedUsers = [], newLeads = 0;
  const diagnostics = [];
  t.mock.method(console, "info", (label, payload) => diagnostics.push({ label, payload: JSON.parse(payload) }));
  t.mock.method(User, "find", filter => {
    assert.ok(filter.phone.$in.some(pattern => pattern.test(phone)));
    return query(protectedUsers);
  });
  t.mock.method(Lead, "findOne", filter =>
    query(record && (filter.assignedTo === undefined || record.assignedTo === String(filter.assignedTo)) ? record : null));
  t.mock.method(Lead, "updateOne", async (filter, update) => {
    assert.equal(filter.phone, phone);
    assert.equal(filter["dialRequest.provider"], "9ance");
    if (filter["dialRequest.key"] === record.dialRequest.key &&
        String(filter["dialRequest.agent"]) === String(record.dialRequest.agent) &&
        filter["dialRequest.state"] === record.dialRequest.state) {
      record.dialRequest.state = update.$set["dialRequest.state"];
      return { modifiedCount: 1 };
    }
    return { modifiedCount: 0 };
  });
  t.mock.method(Lead, "findOneAndUpdate", (filter, update, options) => {
    assert.equal(filter.phone, phone);
    const change = update.$set.dialRequest;
    if (!options.upsert) {
      const shared = filter.assignedTo === undefined;
      if (shared) {
        assert.deepEqual(Object.keys(update.$set), ["dialRequest"]);
        assert.equal(filter.status.$ne, "closed");
        assert.deepEqual(filter.lastOutcome.$nin, ["do_not_call", "number_not_in_use"]);
      }
      if (!record || (!shared && record.assignedTo !== String(filter.assignedTo)) || record.status === "closed" ||
          ["do_not_call", "number_not_in_use"].includes(record.lastOutcome) || record.dialRequest?.key === change.key ||
          record.dialRequest?.state === "pending") return query(null);
      record.dialRequest = change;
      return query(record);
    }
    assert.equal(filter.assignedTo, null);
    assert.equal(filter.status, "new");
    assert.equal(filter.manualDistributionOnly.$ne, true);
    assert.equal(filter.assignmentPending.$ne, true);
    assert.equal(filter.accountOpened.$ne, true);
    assert.deepEqual(filter.lastOutcome.$nin, ["do_not_call", "number_not_in_use"]);
    assert.ok(filter.crmFormerAgents.$ne);
    assert.equal(filter["dialRequest.key"].$ne, change.key);
    assert.equal(change.state, "pending");
    assert.equal(update.$set.assignedAt, change.startedAt);
    if (record?.assignedTo || record?.manualDistributionOnly || record?.status === "closed") {
      throw Object.assign(new Error("duplicate"), { code: 11000, keyPattern: { phone: 1 } });
    }
    if (!record) {
      newLeads++;
      assert.match(update.$setOnInsert.leadId, /^BDFX-/);
      record = { ...update.$setOnInsert };
    }
    assert.equal(update.$set.source, undefined);
    Object.assign(record, update.$set, { assignedTo: String(update.$set.assignedTo) });
    return query(record);
  });
  const enter = (agent, number, request = key, user = sip) => dialNumber({ id: agent }, number, request, user);
  await assert.rejects(enter(id, "not a phone number"), { status: 400 });
  await assert.rejects(enter(id, phone, "bad-request"), { status: 400 });
  await assert.rejects(enter(id, phone, key, "wrong-line"), { status: 409 });
  await assert.rejects(enter(id, "+971501234567"), { status: 409 });
  protectedUsers = [{ residenceCountry: "AE" }];
  await assert.rejects(enter(id, phone), { status: 409 });
  assert.equal(record, null);
  protectedUsers = [];
  const attempts = await Promise.allSettled([enter(id, "+1 202-555-0101"), enter(other, "0012025550101")]);
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
  assert.equal(attempts.find(a => a.status === "rejected").reason.status, 409);
  assert.equal(newLeads, 1);
  assert.equal(record.source, "CRM dial pad");
  assert.equal(record.assignedTo, id);
  await assert.rejects(enter(id, phone), { status: 409 });
  const second = "248adc6a-57d4-4c08-9b92-f17824860fc2";
  const disposition = { kind: "sip_reject", sip: 480, q850: 38, rawHeader: phone };
  await endBrowserDial({ id: other }, phone, key, disposition);
  assert.equal(record.dialRequest.state, "pending");
  assert.equal(diagnostics.length, 0);
  await endBrowserDial({ id }, phone, key, disposition);
  assert.equal(record.dialRequest.state, "completed");
  await endBrowserDial({ id }, phone, key, disposition);
  assert.deepEqual(diagnostics, [{ label: "BDFX 9ance browser call ended",
    payload: { kind: "sip_reject", sip: 480, q850: 38, sipAnswered: false, registrationLost: false } }]);
  await assert.rejects(enter(id, phone), { status: 409 });
  assert.deepEqual(await enter(id, phone, second), { phone });
  await endBrowserDial({ id }, phone, key);
  assert.equal(record.dialRequest.state, "pending");
  assert.equal(record.dialRequest.key, second);
  assert.equal(newLeads, 1);
  record = { phone, status: "new", source: "Upload", assignedTo: null };
  assert.deepEqual(await enter(id, phone), { phone });
  assert.equal(record.source, "Upload");
  assert.equal(record.assignedTo, id);
  for (const existing of [{ assignedTo: other }, { manualDistributionOnly: true }]) {
    record = { phone, ...existing };
    protectedUsers = [{ crmAssignedAgent: other, crmFormerAgents: [id] }];
    assert.deepEqual(await enter(id, phone), { phone });
    assert.deepEqual(record, { phone, ...existing, dialRequest: record.dialRequest });
    assert.equal(record.dialRequest.key, key);
  }
  record = null;
  await enter(id, phone);
  assert.equal(record.assignedTo, other);
  for (const unavailable of [{ status: "closed" }, { status: "closed", lastOutcome: "do_not_call" }]) {
    record = { phone, ...unavailable };
    await assert.rejects(enter(id, phone), { status: 409 });
    assert.equal(record.dialRequest, undefined);
  }
});

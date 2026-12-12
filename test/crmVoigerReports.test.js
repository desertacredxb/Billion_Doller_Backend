const assert = require("node:assert/strict");
const test = require("node:test");
const { readConfig, prepareDial, verifiedCall, fetchPage, syncReports } = require("../services/crmVoigerReports.service");

const agent = "000000000000000000000001";
const secondAgent = "000000000000000000000002";
const lead = "000000000000000000000003";
const voigerAgent = "00000000-1111-4222-8333-444444444445";
const tracking = "00000000-1111-4222-8333-444444444446";
const callId = "00000000-1111-4222-8333-444444444447";
const phone = "+94771234567";
const requestedAt = new Date("2026-12-12T09:30:00Z");
const now = new Date("2026-12-12T09:31:15Z");
const env = { BDFX_VOIGER_API_BASE: "https://api.fixture.core.voiger.io/v1/",
  BDFX_VOIGER_REPORT_PAT: "voi_pat_synthetic_test_value",
  BDFX_VOIGER_AGENT_LINKS: JSON.stringify({ [agent]: voigerAgent }) };
const attempt = { _id: tracking, agent, lead, voigerAgent, phone, requestedAt };
const row = { id: callId, tracking_id: tracking, direction: "outbound", status: "finished", result: "answered",
  caller: { type: "agent", reference: voigerAgent }, callee: { type: "phone", number: "0771234567" },
  started_at: "2026-12-12T09:30:03Z", answered_at: "2026-12-12T09:30:20Z", talk_time: 17 };

test("Voiger reporting requires a documented HTTPS API host, scoped token and unique agent links", async () => {
  const config = readConfig(env);
  assert.equal(config.base, "https://api.fixture.core.voiger.io");
  assert.equal(config.agents.get(agent), voigerAgent);
  assert.equal(readConfig({}), null);
  for (const value of ["http://api.fixture.core.voiger.io", "https://api.fixture.core.voiger.io.example.invalid",
    "https://api.fixture.core.voiger.io/elsewhere", "https://api.fixture.core.voiger.io@elsewhere.invalid"]) {
    assert.equal(readConfig({ ...env, BDFX_VOIGER_API_BASE: value }), null);
  }
  assert.equal(readConfig({ ...env, BDFX_VOIGER_AGENT_LINKS: JSON.stringify({ [agent]: voigerAgent, [secondAgent]: voigerAgent }) }), null);
  assert.deepEqual(await fetchPage(config, { _limit: 100 }, async (url, options) => {
    assert.equal(url, config.base + "/v1/admin/calls");
    assert.equal(options.headers.Authorization, "Bearer " + env.BDFX_VOIGER_REPORT_PAT);
    assert.equal(options.maxRedirects, 0);
    return { data: { calls: [] } };
  }), []);
});

test("dial preparation links only a provisioned caller and returns an opaque tracking ID", async () => {
  const saved = [];
  const options = { config: readConfig(env), now: requestedAt, attempts: { create: async value => saved.push(value) } };
  const dial = await prepareDial(agent, lead, phone, options);
  assert.deepEqual(Object.keys(dial).sort(), ["phone", "trackingId"]);
  assert.equal(dial.phone, phone);
  assert.deepEqual(saved.map(value => [value._id, value.agent, value.lead, value.phone, value.voigerAgent]),
    [[dial.trackingId, agent, lead, phone, voigerAgent]]);
  await prepareDial(secondAgent, lead, phone, options);
  await prepareDial(agent, lead, phone, { ...options, config: null });
  assert.equal(saved.length, 1);
});

test("the finished Voiger report must match the tracking ID, agent, number and call window", () => {
  assert.deepEqual(verifiedCall(row, attempt, now), {
    eventKey: "voiger:" + tracking, providerCallId: callId, kind: "voiger", agent, lead, customerPhone: phone,
    attempted: true, occurredAt: new Date(row.started_at), connected: true, customerAnsweredAt: new Date(row.answered_at), talkSeconds: 17,
  });
  for (const changes of [{ tracking_id: callId }, { direction: "inbound" }, { status: "ringing" },
    { caller: { type: "agent", reference: tracking } }, { callee: { number: "+12025550101" } },
    { started_at: "2026-12-12T09:00:03Z" }, { answered_at: null }, { phantom: true }]) {
    assert.equal(verifiedCall({ ...row, ...changes }, attempt, now), null);
  }
  assert.equal(verifiedCall({ ...row, talk_time: undefined }, attempt, now).talkSeconds, null);
  assert.equal(verifiedCall({ ...row, result: "busy", answered_at: null }, attempt, now).connected, false);
  assert.equal(verifiedCall({ ...row, voicemail: true }, attempt, now).connected, false);
});

test("a verified report settles its pending attempt, including after a partial write", async () => {
  const stored = new Map();
  const pending = new Map([[tracking, attempt]]);
  const query = select => ({ sort() { return this; }, limit() { return this; }, lean: async () => select() });
  const attempts = {
    findOne: () => query(() => [...pending.values()][0]), find: () => query(() => [...pending.values()]),
    updateMany: async () => {},
    deleteOne: async ({ _id }) => pending.delete(_id),
  };
  let failRepair = true;
  let reads = 0;
  const options = {
    now, attempts, ensure: async () => {},
    calls: { updateOne: async (filter, update, options) => {
      assert.equal(options.upsert, true);
      if (!stored.has(filter.eventKey)) stored.set(filter.eventKey, update.$setOnInsert);
    } },
    reconcile: async ids => {
      assert.deepEqual(ids, [lead]);
      if (failRepair) throw new Error("temporary database error");
    },
    readPage: async (_config, params) => {
      reads++;
      assert.deepEqual(params.agent_id, [voigerAgent]);
      assert.deepEqual(params.direction, ["outbound"]);
      assert.ok(params.started_at__gte < row.started_at && params.started_at__lte > row.started_at);
      return [{ ...row, tracking_id: callId }, row, row];
    },
  };
  const config = readConfig(env);
  await assert.rejects(syncReports(config, options), /temporary database error/);
  assert.equal(pending.size, 1);
  failRepair = false;
  assert.equal(await syncReports(config, options), 1);
  assert.equal(await syncReports(config, options), 0);
  assert.equal(stored.size, 1);
  assert.equal(pending.size, 0);
  assert.equal(reads, 2);
});

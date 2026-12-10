const test = require("node:test");
const assert = require("node:assert/strict");
const { createSync, callReport } = require("../services/crmIndiaVoiceSync.service");
const agent = { _id: "agent-1", crmIndiaVoiceAgentNumber: "+919876543210", crmIndiaVoiceDeskphone: "*12345" };
const offset = "+05:30";
const now = Date.parse("2026-02-03T12:00:00Z");
const row = { sid_id: "1770100000.0123456", deskphone: "12345", member_num: "09876543210", caller_num: "12025550101",
  callresult: "Click-to-call", callstatus: "ANSWER", startdatetime: "2026-02-03 13:20:00", enddatetime: "2026-02-03 13:20:45",
  LegB_Start_time: "2026-02-03 13:20:03", LegB_Picked_time: "2026-02-03 13:20:15" };

test("report uses the precise provider SID and customer pickup for the assigned outbound line", () => {
  const r = callReport(row, agent, offset, now);
  assert.equal(r.CallSid, row.sid_id);
  assert.equal(callReport({ ...row, sid_id: "12345678" }, agent, offset, now).CallSid, "12345678");
  assert.equal(r.DestinationNumber, row.caller_num);
  assert.equal(r.LegB_Picked_time, row.LegB_Picked_time);
  for (const invalid of [{ member_num: "09876543211" }, { deskphone: "12346" }, { callresult: "No Answer" },
    { callstatus: "CANCEL-agent" }, { LegB_Picked_time: "0000-00-00 00:00:00" }, { sid_id: 1770100000.123 },
    { enddatetime: "2026-02-12 14:00:00" }]) assert.equal(callReport({ ...row, ...invalid }, agent, offset, now), null);
  assert.equal(callReport({ ...row, callstatus: "CANCEL-customer", LegB_Picked_time: "0000-00-00 00:00:00" },
    agent, offset, now).LegB_Picked_time, "");
});

test("polls mapped numbers, paginates backfill, retries failed writes and shares webhook event IDs", async () => {
  const env = { BDFX_INDIAVOICE_API_USERNAME: "test", BDFX_INDIAVOICE_API_PASSWORD: "test" };
  const staff = { find: filter => { assert.equal(filter.enabled, true); return { select: () => ({ lean: () => [agent] }) }; } };
  const ids = [], pages = [];
  let fail = true;
  const sync = createSync({ env, staff, now: () => now, log: { info() {}, warn() {} },
    post: async (url, body, opts) => {
      assert.match(url, /\/api_v3\/call_list_v2$/);
      assert.equal(opts.maxRedirects, 0);
      assert.equal(opts.timeout, 20000);
      assert.equal(opts.fetchOptions.redirect, "error");
      assert.equal(body.get("member_num"), "09876543210");
      assert.equal(body.get("deskphone"), "12345");
      const page = +body.get("current_page");
      pages.push(page);
      const result = page === 1 ? Array.from({ length: 25 }, (_, i) => ({ ...row, sid_id: row.sid_id + i })) : [row];
      return { data: { type: "success", current_page: String(page), total: "26", result } };
    },
    save: async (r, zone, mapped) => {
      assert.equal(zone, offset);
      assert.equal(mapped._id, agent._id);
      if (fail) { fail = false; throw Error("temporary"); }
      ids.push(r.CallSid); return true;
    } });
  await sync.tick(); await sync.tick(); await sync.tick();
  assert.deepEqual(pages, [1, 1, 2, 1]);
  assert.equal(ids.length, 26);
  assert.equal(new Set(ids).size, 26);
});

test("a scoped replay can recover older calls using the provider-issued extension", async () => {
  const mainLine = { ...agent, crmIndiaVoiceDeskphone: "6543210", crmIndiaVoiceExtension: "*12345" };
  const other = { _id: "agent-2", crmIndiaVoiceAgentNumber: "+919876543211", crmIndiaVoiceDeskphone: "34567", crmIndiaVoiceExtension: "*34567" };
  const env = { BDFX_INDIAVOICE_API_USERNAME: "test", BDFX_INDIAVOICE_API_PASSWORD: "test", BDFX_INDIAVOICE_HISTORY_FROM: "12345:2026-01-20" };
  const old = { ...row, startdatetime: "2026-01-20 01:30:00", enddatetime: "2026-01-20 01:30:45",
    LegB_Start_time: "2026-01-20 01:30:03", LegB_Picked_time: "2026-01-20 01:30:15" };
  const beforeStart = { ...old, sid_id: "9919", startdatetime: "2026-01-20 01:29:59" };
  const calls = [], warnings = [], info = [];
  const sync = createSync({ env, now: () => now, staff: { find: () => ({ select: () => ({ lean: () => [mainLine, other] }) }) },
    log: { info: (...args) => info.push(args), warn: (...args) => warnings.push(args) },
    post: async (_url, body) => {
      const line = body.get("deskphone");
      const page = Number(body.get("current_page"));
      calls.push([line, page]);
      if (line === "6543210") return { data: { type: "error", message: "not passed to application logs" } };
      const result = line === "12345" ? [old, beforeStart, { ...old, sid_id: "9918", member_num: "09876543211" }] :
        [{ ...old, deskphone: line, member_num: "09876543211", sid_id: "9917" }];
      return { data: { type: "success", current_page: page, total: result.length, result } };
    }, save: async (report, _, mapped) => { calls.push(["saved", report.CallSid, mapped._id]); return true; } });
  await sync.tick();
  assert.ok(calls.some(([line]) => line === "12345"));
  assert.deepEqual(calls.filter(([tag]) => tag === "saved"), [["saved", row.sid_id, mainLine._id]]);
  assert.ok(info.some(([label]) => label.includes("replay completed")));
  assert.doesNotMatch(JSON.stringify(warnings), /not passed to application logs/);
});

test("an empty provider deskphone reply falls back to the exact linked member for its history", async () => {
  const mapped = { ...agent, crmIndiaVoiceDeskphone: "6543210", crmIndiaVoiceExtension: "*12345" };
  const selected = { ...row, deskphone: "12346" };
  const requests = [], saved = [];
  const env = { BDFX_INDIAVOICE_API_USERNAME: "test", BDFX_INDIAVOICE_API_PASSWORD: "test", BDFX_INDIAVOICE_HISTORY_FROM: "12345:2026-02-01" };
  const sync = createSync({ env, now: () => now, staff: { find: () => ({ select: () => ({ lean: () => [mapped] }) }) },
    log: { info() {}, warn() {} }, post: async (_url, body, options) => {
      assert.equal(body.get("member_num"), "09876543210");
      const page = Number(body.get("current_page"));
      requests.push([body.get("deskphone"), page, options.adapter]);
      assert.equal(options.maxRedirects, 0);
      if (requests.length === 1) throw Object.assign(new Error("timed out"), { code: "ECONNABORTED" });
      assert.equal(options.fetchOptions.redirect, "error");
      if (body.has("deskphone")) return { data: { type: "success", current_page: 1, total: "0", result: null } };
      const result = page === 1 ? Array.from({ length: 25 }, (_, i) => ({ ...selected, sid_id: `2${100 + i}` })) :
        [selected, { ...selected, callresult: "Incoming", sid_id: "3472" }, { ...selected, LegB_Picked_time: "", sid_id: "3473" }];
      return { data: { type: "success", current_page: page, total: 28, result } };
    }, save: async (accepted) => { saved.push(accepted.CallSid); return true; } });
  await sync.tick();
  assert.deepEqual(requests, [["6543210", 1, "http"], ["6543210", 1, "fetch"], ["12345", 1, "fetch"],
    [null, 1, "fetch"], [null, 2, "fetch"]]);
  assert.equal(saved.length, 26);
  assert.equal(saved.at(-1), row.sid_id);
});

test("member history refuses a provider response containing a different agent", async () => {
  const mapped = { ...agent, crmIndiaVoiceExtension: "*12345" };
  const env = { BDFX_INDIAVOICE_API_USERNAME: "test", BDFX_INDIAVOICE_API_PASSWORD: "test", BDFX_INDIAVOICE_HISTORY_FROM: "12345:2026-02-01" };
  const saved = [];
  const sync = createSync({ env, now: () => now, staff: { find: () => ({ select: () => ({ lean: () => [mapped] }) }) },
    log: { info() {}, warn() {} }, post: async (_url, body) => ({ data: { type: "success", current_page: 1,
      total: body.has("deskphone") ? 0 : 2,
      result: body.has("deskphone") ? null : [row, { ...row, member_num: "09876543211" }] } }),
    save: async (r) => { saved.push(r); return true; } });
  await sync.tick();
  assert.deepEqual(saved, []);
});

test("resumes a verified member history checkpoint when its provider row count still matches", async () => {
  const mapped = { ...agent, crmIndiaVoiceExtension: "*12345" };
  const env = { BDFX_INDIAVOICE_API_USERNAME: "test", BDFX_INDIAVOICE_API_PASSWORD: "test",
    BDFX_INDIAVOICE_HISTORY_FROM: "12345:2026-02-01:2:51" };
  for (const total of [51, 52]) {
    const pages = [];
    const sync = createSync({ env, now: () => now, staff: { find: () => ({ select: () => ({ lean: () => [mapped] }) }) },
      log: { info() {}, warn() {} }, post: async (_url, body, options) => {
        assert.equal(body.has("deskphone"), false);
        assert.equal(options.timeout, 45000);
        const page = Number(body.get("current_page"));
        pages.push(page);
        const result = Array.from({ length: page < 3 ? 25 : total - 50 },
          (_, i) => ({ ...row, deskphone: "99999", sid_id: `${page}${100 + i}` }));
        return { data: { type: "success", current_page: page, total, result } };
      }, save: async () => true });
    await sync.tick();
    assert.deepEqual(pages, total === 51 ? [1, 3] : [1, 2, 3]);
  }
});

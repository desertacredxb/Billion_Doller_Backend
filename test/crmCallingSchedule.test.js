const test = require("node:test");
const assert = require("node:assert/strict");
const { callingCycle, createCallingScheduleSync } = require("../services/crmCallingSchedule.service");

const env = { BDFX_N8N_BUSINESS_REPORT_TOKEN: "fixture" };
const logger = { info() {}, warn() {} };

test("the daily refresh uses the new Dubai date and payroll cycle at midnight", async () => {
  let time = Date.parse("2026-12-20T19:59:59Z");
  const requests = [];
  const schedule = createCallingScheduleSync({ env, logger, now: () => time, load: async range => { requests.push(range); return []; } });
  await schedule.refreshToday();
  await schedule.refreshToday();
  time += 1000;
  await schedule.refreshToday();
  assert.deepEqual(requests, [
    { from: "2026-12-01", through: "2026-12-20", until: "2026-12-31" },
    { from: "2026-11-21", through: "2026-12-20", until: "2026-12-20" },
    { from: "2026-12-01", through: "2026-12-21", until: "2026-12-31" },
    { from: "2026-12-21", through: "2026-12-21", until: "2027-01-20" },
  ]);
});

test("schedule readers share their request and retain only the matching day's last confirmed schedule on outage", async () => {
  let time = Date.parse("2026-12-10T20:16:00Z"), calls = 0;
  const employees = [{ crmId: "example", workdays: { "2026-12-11": 0.5 } }];
  const schedule = createCallingScheduleSync({ env, logger, now: () => time, load: async () => {
    if (++calls === 1) return employees;
    throw new Error("HTTP 502");
  } });
  const range = callingCycle("2026-12-11", true);
  const [first, second] = await Promise.all([schedule.readSchedule(range), schedule.readSchedule(range)]);
  assert.equal(calls, 1);
  assert.equal(first.stale, false);
  assert.deepEqual(second, first);
  time += 60_000;
  const delayed = await schedule.readSchedule(range);
  assert.deepEqual(delayed, { ...first, stale: true });
  assert.deepEqual(schedule.currentSchedule(range).employees, employees);
  time = Date.parse("2026-12-11T20:00:00Z");
  assert.equal(await schedule.readSchedule(callingCycle("2026-12-12", true)), null);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { createLeadReporter } = require("../services/metaLead.service");

const origin = "https://www.billiondollarfx.com";
const now = Date.parse("2026-12-12T09:10:11Z");
const env = { META_PIXEL_ID: "1540772317959852", META_CAPI_ACCESS_TOKEN: "synthetic-meta-token" };
const request = (sourceUrl, context = {}, requestOrigin = origin) => ({
  ip: "203.0.113.4",
  get: name => ({ origin: requestOrigin, "user-agent": "Synthetic browser" })[name],
  body: {
    email: "customer@example.invalid",
    phone: "+12025550123",
    metaLead: { sourceUrl, ...context },
  },
});

test("Meta receives the shared Lead ID, clean URL and allowlisted browser fields", () => {
  const posts = [];
  const report = createLeadReporter({ env: { ...env, META_TEST_EVENT_CODE: "ignored" }, now: () => now,
    request: async (url, options) => {
      posts.push({ url, method: options.method, headers: options.headers, body: JSON.parse(options.body) });
      return new Response('{"events_received":1}');
    },
  });
  const id = report(request(origin + "/learn/india/hi?utm_campaign=campaign&email=customer@example.invalid&fbclid=new-click#private", {
    fbp: "fb.1.1234567890123.123456789", fbc: "fb.1.1234567890123.previous-click",
    em: "unused", ph: "unused", external_id: "unused",
  }));
  assert.match(id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(posts, [{
    url: "https://graph.facebook.com/v25.0/1540772317959852/events",
    method: "POST",
    headers: { Authorization: "Bearer synthetic-meta-token", "Content-Type": "application/json" },
    body: { data: [{
      event_name: "Lead", event_id: id, event_time: now / 1000, action_source: "website",
      event_source_url: origin + "/learn/india/hi",
      user_data: { client_user_agent: "Synthetic browser", client_ip_address: "203.0.113.4",
        fbp: "fb.1.1234567890123.123456789", fbc: `fb.1.${now}.new-click` },
    }] },
  }]);
});

test("Meta retains the original click cookie and accepts traffic without tracking parameters", () => {
  const events = [];
  const report = createLeadReporter({ env, request: async (_url, options) => {
    events.push(JSON.parse(options.body).data[0]);
    return new Response('{"events_received":1}');
  } });
  const fbc = "fb.1.1234567890123.valid-click";
  const first = report(request(origin + "/contact", { fbc, fbclid: "valid-click" }));
  const second = report(request(origin + "/register", { fbp: "invalid@example.invalid", fbc: "invalid" }));
  assert.notEqual(first, second);
  assert.equal(events[0].user_data.fbc, fbc);
  assert.equal(events[1].user_data.fbc, undefined);
  assert.equal(events[1].user_data.fbp, undefined);
});

test("unconfigured and non-BDFX requests do not produce a conversion", () => {
  const noPost = () => assert.fail("Unexpected request to Meta");
  const report = createLeadReporter({ env, request: noPost });
  assert.equal(report(request("https://example.invalid/contact")), undefined);
  assert.equal(report(request(origin + "/contact", {}, "https://example.invalid")), undefined);
  assert.equal(report({ body: { email: "client@example.invalid" } }), undefined);
  assert.equal(createLeadReporter({ env: {}, request: noPost })(request(origin + "/contact")), undefined);
});

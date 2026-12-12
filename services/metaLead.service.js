const { randomUUID } = require("node:crypto");
const { isIP } = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");

const origins = new Set(["https://www.billiondollarfx.com", "https://billiondollarfx.com"]);
const clickId = /^[\w-]{1,500}$/;
const browserCookie = /^fb\.\d{1,3}\.\d{13}\.\d{1,40}$/;
const clickCookie = /^fb\.\d{1,3}\.\d{13}\.[\w-]{1,500}$/;

function buildLead(req, eventId, now) {
  const context = req.body?.metaLead;
  if (!context || typeof context.sourceUrl !== "string" || context.sourceUrl.length > 4096 ||
      !origins.has(req.get?.("origin"))) return;
  let page;
  try { page = new URL(context.sourceUrl); } catch { return; }
  if (!origins.has(page.origin) || page.username || page.password) return;
  const agent = req.get("user-agent");
  if (!agent) return;

  // Only advertising/browser identifiers are allowed in user_data.
  const userData = { client_user_agent: agent };
  if (typeof req.ip === "string" && isIP(req.ip)) userData.client_ip_address = req.ip;
  if (typeof context.fbp === "string" && browserCookie.test(context.fbp)) userData.fbp = context.fbp;
  if (typeof context.fbc === "string" && clickCookie.test(context.fbc)) userData.fbc = context.fbc;
  const fbclid = context.fbclid || page.searchParams.get("fbclid");
  if (typeof fbclid === "string" && clickId.test(fbclid) && userData.fbc?.split(".")[3] !== fbclid) {
    userData.fbc = `fb.1.${now}.${fbclid}`;
  }
  page.search = "";
  page.hash = "";
  return {
    event_name: "Lead",
    event_id: eventId,
    event_time: Math.floor(now / 1000),
    action_source: "website",
    event_source_url: page.href,
    user_data: userData,
  };
}

async function deliver(url, token, event, request) {
  let status;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await request(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ data: [event] }),
        redirect: "error",
        signal: AbortSignal.timeout(4000),
      });
      status = response.status;
      if (response.ok && (await response.json()).events_received === 1) return;
      if (!response.ok) await response.body?.cancel();
      if (status !== 429 && status < 500) break;
    } catch { /* Retry a transient failure once with the original event ID. */ }
    if (attempt === 0) await delay(750, undefined, { ref: false });
  }
  console.warn("Meta Lead delivery was not confirmed.", status ?? "network error");
}

function createLeadReporter({ env = process.env, request = fetch, now = Date.now } = {}) {
  return function reportMetaLead(req) {
    const { META_PIXEL_ID: pixel, META_CAPI_ACCESS_TOKEN: token } = env;
    if (!/^\d{10,20}$/.test(pixel || "") || !token) return;
    const eventId = randomUUID();
    const event = buildLead(req, eventId, now());
    if (!event) return;
    void deliver(`https://graph.facebook.com/v25.0/${pixel}/events`, token, event, request);
    return eventId;
  };
}

module.exports = { createLeadReporter, reportMetaLead: createLeadReporter() };

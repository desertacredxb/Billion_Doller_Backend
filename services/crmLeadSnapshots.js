const { isCountryDesk } = require("./crmDeskScope");

const refreshInterval = 30_000;
// Finish a stalled summary before the 30-second CRM requests that depend on it expire.
const summaryQueryOptions = Object.freeze({ timeoutMS: 20_000 });
const deskKey = desk => isCountryDesk(desk) ? desk : null;

function createDeskSnapshots() {
  const entries = new Map();

  function read(desk, load) {
    const key = deskKey(desk);
    const current = entries.get(key);
    if (current && !current.invalidated && current.expiresAt > Date.now()) return current.result;
    if (current?.pending) {
      // A refresh after a write must begin after the old query finishes.
      const refresh = () => read(desk, load);
      return current.result.then(refresh, refresh);
    }

    const expiresAt = Date.now() + refreshInterval;
    const entry = { expiresAt: Infinity, pending: true, invalidated: false };
    entry.result = Promise.resolve().then(load).then(value => {
      entry.expiresAt = expiresAt;
      entry.pending = false;
      return value;
    }, error => {
      entries.delete(key);
      throw error;
    });
    entries.set(key, entry);
    return entry.result;
  }

  function invalidate(desk) {
    const current = entries.get(deskKey(desk));
    if (current) current.invalidated = true;
  }

  return { read, invalidate };
}

const teamBankSnapshots = createDeskSnapshots();
const sourceSnapshots = createDeskSnapshots();

function invalidateLeadSnapshots(desk) {
  teamBankSnapshots.invalidate(desk);
  sourceSnapshots.invalidate(desk);
}

module.exports = { teamBankSnapshots, sourceSnapshots, summaryQueryOptions, invalidateLeadSnapshots };

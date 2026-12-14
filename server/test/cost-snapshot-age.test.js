const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');

test('only complete Azure cost snapshots captured within the last hour are usable', () => {
  const start = source.indexOf('const MAX_STALE_COST_AGE_MS');
  const end = source.indexOf('\nfunction loadPersistentCostCache(', start);
  assert.ok(start >= 0 && end > start);

  const sandbox = { process: { env: {} } };
  vm.runInNewContext(
    `${source.slice(start, end)}\nthis.isUsable = hasUsableCostSnapshot;`,
    sandbox,
  );

  const now = Date.now();
  const snapshot = {
    configured: true,
    costAvailable: true,
    asOf: new Date(now - 60 * 60 * 1000).toISOString(),
    totalCost: 0,
    dailyCost: [{ amount: 0 }],
    byService: [{ amount: 0 }],
    byRegion: [{ amount: 0 }],
  };

  assert.equal(sandbox.isUsable(snapshot, now), true);
  assert.equal(sandbox.isUsable({ ...snapshot, asOf: new Date(now - 60 * 60 * 1000 - 1).toISOString() }, now), false);
  assert.equal(sandbox.isUsable({ ...snapshot, asOf: undefined }, now), false);
});

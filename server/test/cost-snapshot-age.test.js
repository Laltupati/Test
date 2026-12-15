const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');

test('detailed snapshots expire after 20 minutes while daily-rollup snapshots persist for a week', () => {
  const start = source.indexOf('const MAX_STALE_COST_AGE_MS');
  const end = source.indexOf('\nfunction loadPersistentCostCache(', start);
  assert.ok(start >= 0 && end > start);

  const sandbox = { process: { env: {} }, throttleRemainingMs: () => 0 };
  vm.runInNewContext(
    `${source.slice(start, end)}\nthis.isUsable = hasUsableCostSnapshot;\nthis.markStale = staleCostSnapshot;`,
    sandbox,
  );

  const now = Date.now();
  const snapshot = {
    configured: true,
    costAvailable: true,
    costQuerySource: 'cost-details-report',
    asOf: new Date(now - 20 * 60 * 1000).toISOString(),
    totalCost: 0,
    dailyCost: [{ amount: 0 }],
    byService: [{ amount: 0 }],
    byRegion: [{ amount: 0 }],
  };

  assert.equal(sandbox.isUsable(snapshot, now), true);
  assert.equal(sandbox.isUsable({ ...snapshot, costQuerySource: 'subscription-compact-query' }, now), true);
  assert.equal(sandbox.isUsable({ ...snapshot, dailyCost: [], byService: [], byRegion: [] }, now), true);
  assert.equal(sandbox.isUsable({ ...snapshot, asOf: new Date(now - 20 * 60 * 1000 - 1).toISOString() }, now), false);
  const dailyRollup = { ...snapshot, costQuerySource: 'subscription-daily-rollup' };
  assert.equal(sandbox.isUsable({ ...dailyRollup, asOf: new Date(now - 6 * 24 * 60 * 60 * 1000).toISOString() }, now), true);
  assert.equal(sandbox.isUsable({ ...dailyRollup, asOf: new Date(now - 7 * 24 * 60 * 60 * 1000 - 1).toISOString() }, now), false);
  assert.equal(sandbox.isUsable({ ...snapshot, asOf: undefined }, now), false);
  const delayed = sandbox.markStale(snapshot);
  assert.equal(delayed.stale, true);
  assert.equal(delayed.retryAfterSeconds, 2);
  assert.equal(delayed.sourceStatus.cost, 'cached');
  assert.equal(sandbox.markStale({ ...snapshot, costDetailsPending: true, retryAfterSeconds: 15 }).retryAfterSeconds, 15);
});

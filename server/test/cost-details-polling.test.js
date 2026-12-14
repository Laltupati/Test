const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');

test('pending Cost Details reports expire from cache before their next poll', () => {
  const start = source.indexOf('function effectiveCacheTtlMs(');
  const end = source.indexOf('\nfunction hasUsableCostSnapshot(', start);
  assert.ok(start >= 0 && end > start);

  const sandbox = { CACHE_TTL_MS: 5 * 60 * 1000 };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.getTtl = effectiveCacheTtlMs;`, sandbox);

  assert.equal(sandbox.getTtl({ costDetailsPending: true, retryAfterSeconds: 15 }), 14000);
  assert.equal(sandbox.getTtl({ partial: true }), 2 * 60 * 1000);
});

test('an in-progress Cost Details poll reschedules the existing report without starting another', async () => {
  const start = source.indexOf('function costDetailsRetryDelayMs(');
  const end = source.indexOf('\nasync function tryCostDetailsReportFallback(', start);
  assert.ok(start >= 0 && end > start);

  const period = { startDate: '2026-12-01', endDate: '2026-12-14' };
  const key = `${period.startDate}|${period.endDate}`;
  const calls = [];
  const sandbox = {
    COST_DETAILS_POLL_MIN_MS: 5000,
    COST_DETAILS_API_VERSION: '2025-03-01',
    costDetailsJobs: new Map([[key, { location: 'https://azure.test/report/1', nextPollAt: 0 }]]),
    costDetailsJobKey: (value) => `${value.startDate}|${value.endDate}`,
    getArmToken: async () => 'test-token',
    persistCostDetailsState: () => {},
    subscriptionScope: () => '/subscriptions/test-subscription',
    downloadCostDetailsManifest: async () => ({}),
    aggregateCostDetailsRows: () => ({ costAvailable: true }),
    fetch: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '20' : null) },
        json: async () => ({ status: 'InProgress' }),
      };
    },
  };
  vm.runInNewContext(
    `${source.slice(start, end)}\nthis.pollReport = tryCostDetailsReportMonth;`,
    sandbox,
  );

  const result = await sandbox.pollReport([], period);
  assert.equal(result.pending, true);
  assert.equal(result.retryAfterSeconds, 20);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://azure.test/report/1');
  assert.ok(sandbox.costDetailsJobs.get(key).nextPollAt > Date.now());
});

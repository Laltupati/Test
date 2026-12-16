const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');
const start = source.indexOf('async function getCostIntelligence(');
const end = source.indexOf('\nasync function getCostSummary(', start);
assert.ok(start >= 0 && end > start);

function createCostReader(savedSnapshot = null, failedRefresh = null, throttleMs = 0) {
  const scheduled = [];
  const backgroundCostResults = new Map();
  if (failedRefresh) backgroundCostResults.set('background-query:2025-12-01|2026-11-30', failedRefresh);
  const sandbox = {
    SUBSCRIPTION_ID: 'test-subscription',
    COST_BACKGROUND_REFRESH_AFTER_MS: 10 * 60 * 1000,
    backgroundCostResults,
    backgroundCostRefreshes: new Map(),
    normalizePeriod: options => ({
      startDate: options.startDate,
      endDate: options.endDate,
      days: 365,
      label: `${options.startDate} to ${options.endDate}`,
    }),
    findCachedCostSnapshot: () => savedSnapshot,
    scheduleHistoricalCostCollection: (...args) => scheduled.push(['historical', ...args]),
    scheduleBackgroundCostRefresh: (...args) => scheduled.push(args),
    staleCostSnapshot: data => ({ ...data, stale: true, partial: true }),
    throttleRemainingMs: () => throttleMs,
    cache: { set() {} },
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.getCostIntelligence = getCostIntelligence;`, sandbox);
  return { getCostIntelligence: sandbox.getCostIntelligence, scheduled };
}

test('dashboard cost requests return immediately and schedule the 12-month query in background', async () => {
  const { getCostIntelligence, scheduled } = createCostReader();
  const result = await getCostIntelligence([], {
    startDate: '2025-12-01',
    endDate: '2026-11-30',
    backgroundCostRefreshOnly: true,
  });

  assert.equal(result.costAvailable, false);
  assert.equal(result.costRefreshPending, true);
  assert.equal(result.period.startDate, '2025-12-01');
  assert.equal(result.period.endDate, '2026-11-30');
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0][2].startDate, '2025-12-01');
  assert.equal(scheduled[0][2].endDate, '2026-11-30');
});

test('completed background cost failures are returned with the Azure reason instead of an endless pending status', async () => {
  const error = 'Subscription-wide Azure Cost query unavailable: HTTP 403 Forbidden';
  const { getCostIntelligence, scheduled } = createCostReader(null, {
    at: Date.now(),
    result: {
      configured: true,
      costAvailable: false,
      costRefreshPending: false,
      throttled: true,
      period: { startDate: '2025-12-01', endDate: '2026-11-30' },
      warnings: [error],
      retryAfterSeconds: 60,
    },
  });
  const result = await getCostIntelligence([], {
    startDate: '2025-12-01',
    endDate: '2026-11-30',
    backgroundCostRefreshOnly: true,
    force: true,
  });

  assert.equal(result.costRefreshPending, false);
  assert.match(result.warnings[0], /HTTP 403 Forbidden/);
  assert.ok(result.retryAfterSeconds > 0);
  assert.equal(scheduled.length, 1);
});

test('a subscription throttle cooldown blocks forced queries for new date ranges', async () => {
  const { getCostIntelligence, scheduled } = createCostReader(null, null, 300000);
  const result = await getCostIntelligence([], {
    startDate: '2026-12-01',
    endDate: '2026-12-15',
    backgroundCostRefreshOnly: true,
    force: true,
  });

  assert.equal(result.costAvailable, false);
  assert.equal(result.costRefreshPending, false);
  assert.equal(result.throttled, true);
  assert.equal(result.retryAfterSeconds, 300);
  assert.equal(scheduled.length, 1);
});

test('a failed background cost query returns before starting resource inventory', async () => {
  let inventoryCalls = 0;
  const sandbox = {
    SUBSCRIPTION_ID: 'test-subscription',
    cache: { get: () => null, set() {} },
    normalizePeriod: options => ({
      startDate: options.startDate,
      endDate: options.endDate,
      days: 365,
      label: `${options.startDate} to ${options.endDate}`,
    }),
    parseAppMap: () => ({}),
    resolveResourceGroupScope: async () => ({
      resourceGroups: ['test-rg'],
      allSubscriptionResourceGroups: true,
      discoverySource: 'subscription',
    }),
    cacheKey: () => 'test-cache',
    effectiveCacheTtlMs: () => 0,
    hasUsableCostSnapshot: () => false,
    costSourceAvailable: load => load.costAvailable === true,
    loadCostRows: async () => ({
      costAvailable: false,
      source: 'subscription-cost-query',
      currency: 'USD',
      warnings: ['Subscription-wide Azure Cost query unavailable: HTTP 403 Forbidden'],
    }),
    listSubscriptionResources: () => {
      inventoryCalls += 1;
      return Promise.resolve([]);
    },
    listResourcesForGroup: async () => [],
    throttleRemainingMs: () => 0,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.getCostIntelligence = getCostIntelligence;`, sandbox);

  const result = await sandbox.getCostIntelligence([], {
    startDate: '2025-12-01',
    endDate: '2026-11-30',
    _backgroundRefresh: true,
  });

  assert.equal(result.costAvailable, false);
  assert.equal(result.costRefreshPending, false);
  assert.match(result.warnings[0], /HTTP 403 Forbidden/);
  assert.equal(inventoryCalls, 0);
});

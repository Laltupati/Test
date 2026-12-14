const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');

test('default monthly cost trend covers the current and previous five calendar months', () => {
  const start = source.indexOf('function defaultMonthlyCostTrendPeriod(');
  const end = source.indexOf('\nfunction costDetailsRetryDelayMs(', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = {};
  vm.runInNewContext(`${source.slice(start, end)}\nthis.getPeriod = defaultMonthlyCostTrendPeriod;`, sandbox);

  assert.deepEqual(
    JSON.parse(JSON.stringify(sandbox.getPeriod(new Date('2026-12-14T19:00:00Z')))),
    { startDate: '2026-07-01', endDate: '2026-12-14' },
  );
});

test('monthly trend is independent of report date filtering and reuses a fresh result', async () => {
  const start = source.indexOf('async function getMonthlyCostTrend(');
  const end = source.indexOf('\nloadPersistentCostCache();', start);
  assert.ok(start >= 0 && end > start);
  let reportCalls = 0;
  const sandbox = {
    SUBSCRIPTION_ID: 'test-subscription',
    INCLUDE_ALL_RESOURCE_GROUPS: true,
    MAX_STALE_COST_AGE_MS: 20 * 60 * 1000,
    monthlyCostTrendSnapshots: new Map(),
    monthlyCostTrendRequests: new Map(),
    monthlyCostTrendScopes: new Map(),
    normalizePeriod: period => period,
    defaultMonthlyCostTrendPeriod: () => ({ startDate: '2026-07-01', endDate: '2026-12-14' }),
    parseAppMap: () => ({}),
    resolveResourceGroupScope: async () => ({ resourceGroups: ['rg-a'], allSubscriptionResourceGroups: true }),
    cacheKey: period => `${period.startDate}|${period.endDate}`,
    tryCostDetailsReportFallback: async (_groups, period) => {
      reportCalls += 1;
      assert.equal(period.startDate, '2026-07-01');
      assert.equal(period.endDate, '2026-12-14');
      return {
        costAvailable: true,
        source: 'cost-details-report',
        currency: 'USD',
        dailyRows: [
          { date: '2026-07-12', amount: 3 },
          { date: '2026-12-14', amount: 8 },
        ],
        detailRows: [
          { date: '2026-07-12', amount: 3, resourceGroup: 'rg-a', serviceName: 'Web', resourceId: '/resource/a', resourceName: 'site-a' },
        ],
      };
    },
    round2: value => Math.round(value * 100) / 100,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.getTrend = getMonthlyCostTrend;`, sandbox);

  const first = await sandbox.getTrend([], new Date('2026-12-14T19:00:00Z'));
  const second = await sandbox.getTrend([], new Date('2026-12-14T19:00:00Z'));

  assert.equal(first.ready, true);
  assert.equal(first.rows.length, 6);
  assert.equal(first.resourceRows[0].resourceGroup, 'rg-a');
  assert.equal(first.resourceRows[0].amount, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(first.rows)), [
    { month: '2026-07', amount: 3 },
    { month: '2026-08', amount: 0 },
    { month: '2026-09', amount: 0 },
    { month: '2026-10', amount: 0 },
    { month: '2026-11', amount: 0 },
    { month: '2026-12', amount: 8 },
  ]);
  assert.equal(second, first);
  assert.equal(reportCalls, 1);
});

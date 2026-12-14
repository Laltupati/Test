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

test('Azure throttle duration in the response body is respected for chart retries', () => {
  const start = source.indexOf('function retryDelayMs(');
  const end = source.indexOf('\nfunction isCostThrottleError(', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = { COST_RETRY_BASE_MS: 3000 };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.getDelay = retryDelayMs;`, sandbox);

  const delay = sandbox.getDelay({ headers: { get: () => null } }, 0, 'Please retry after 10 hour(s) and 13 minute(s) and 17 second(s)');

  assert.equal(delay, (10 * 3600 + 13 * 60 + 17) * 1000);
});

test('monthly trend uses one grouped Monthly Cost Management query', async () => {
  const start = source.indexOf('async function querySubscriptionMonthlyTrend(');
  const end = source.indexOf('\nasync function loadCostRows(', start);
  assert.ok(start >= 0 && end > start);
  let queryCount = 0;
  const columns = ['PreTaxCost', 'Currency', 'UsageDate', 'ResourceGroupName', 'ResourceId', 'ServiceName', 'ResourceLocation'];
  const columnIndex = name => columns.indexOf(name);
  const sandbox = {
    customTimeframe: period => ({ timeframe: 'Custom', timePeriod: period }),
    resourceGroupFilter: groups => ({ dimensions: { name: 'ResourceGroupName', values: groups } }),
    subscriptionScope: () => '/subscriptions/test-subscription',
    costQuery: async (_scope, body) => {
      queryCount += 1;
      assert.equal(body.dataset.granularity, 'Monthly');
      assert.deepEqual(JSON.parse(JSON.stringify(body.dataset.grouping.map(item => item.name))), [
        'ResourceGroupName', 'ResourceId', 'ServiceName', 'ResourceLocation',
      ]);
      return {};
    },
    parseCostRows: () => ({
      columns,
      idx: columnIndex,
      costIdx: 0,
      currencyIdx: 1,
      rows: [
        [25, 'USD', '202607', 'rg-a', '/subscriptions/s/resourceGroups/rg-a/providers/Microsoft.Web/sites/site-a', 'Web', 'eastus'],
      ],
    }),
    normalizeCostDate: value => `${String(value).slice(0, 4)}-${String(value).slice(4, 6)}-${String(value).slice(6, 8)}`,
    rgNameFromResourceId: id => String(id).split('/resourceGroups/')[1]?.split('/')[0] || null,
    rgKey: value => String(value).toLowerCase(),
    requiredCostNumber: value => Number(value),
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.queryMonthly = querySubscriptionMonthlyTrend;`, sandbox);

  const rows = await sandbox.queryMonthly(['rg-a'], { from: '2026-07-01', to: '2026-12-15' }, false);

  assert.equal(queryCount, 1);
  assert.equal(rows[0].month, '2026-07');
  assert.equal(rows[0].amount, 25);
  assert.equal(rows[0].resourceLocation, 'eastus');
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
    querySubscriptionMonthlyTrend: async (_groups, period) => {
      reportCalls += 1;
      assert.equal(period.startDate, '2026-07-01');
      assert.equal(period.endDate, '2026-12-14');
      return [
        { month: '2026-07', amount: 3, resourceGroup: 'rg-a', serviceName: 'Web', resourceId: '/resource/a', resourceName: 'site-a', currency: 'USD' },
        { month: '2026-12', amount: 8, resourceGroup: 'rg-a', serviceName: 'Web', resourceId: '/resource/a', resourceName: 'site-a', currency: 'USD' },
      ];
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

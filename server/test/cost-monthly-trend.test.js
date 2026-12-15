const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');

function getTrendHelpers() {
  const start = source.indexOf('function defaultMonthlyCostTrendPeriod(');
  const end = source.indexOf('\nfunction costDetailsRetryDelayMs(', start);
  const sandbox = {
    normalizeCostDate: value => String(value || '').slice(0, 10),
    round2: value => Math.round((Number(value) || 0) * 100) / 100,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.helpers = { defaultMonthlyCostTrendPeriod, buildMonthlyCostTrend };`, sandbox);
  return sandbox.helpers;
}

test('monthly trend period is fixed to the latest six calendar months', () => {
  const { defaultMonthlyCostTrendPeriod } = getTrendHelpers();
  assert.deepEqual(
    JSON.parse(JSON.stringify(defaultMonthlyCostTrendPeriod(new Date('2026-12-14T12:00:00Z')))),
    { startDate: '2026-07-01', endDate: '2026-12-14' },
  );
});

test('monthly trend emits six months and fills months without costs with zero', () => {
  const { buildMonthlyCostTrend } = getTrendHelpers();
  const trend = buildMonthlyCostTrend([
    { date: '2026-07-03', amount: 4.25 },
    { date: '2026-07-20', amount: 5.75 },
    { date: '2026-12-14', amount: 10 },
    { date: '2026-06-30', amount: 100 },
  ], 'USD', '2026-12-14T12:00:00.000Z', new Date('2026-12-14T12:00:00Z'));

  assert.deepEqual(JSON.parse(JSON.stringify(trend.rows)), [
    { month: '2026-07', amount: 10 },
    { month: '2026-08', amount: 0 },
    { month: '2026-09', amount: 0 },
    { month: '2026-10', amount: 0 },
    { month: '2026-11', amount: 0 },
    { month: '2026-12', amount: 10 },
  ]);
});

test('selected-period costs are aggregated from daily rollup rows without querying Azure per range', async () => {
  const start = source.indexOf('async function loadCostRows(');
  const end = source.indexOf('\nfunction parseCostRows(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const rows = [
    { date: '2026-11-01', resourceGroup: 'rg-a', amount: 10, currency: 'USD' },
    { date: '2026-11-02', resourceGroup: 'rg-a', amount: 5, currency: 'USD' },
    { date: '2026-11-02', resourceGroup: 'rg-b', amount: 7, currency: 'USD' },
    { date: '2026-12-01', resourceGroup: 'rg-a', amount: 3, currency: 'USD' },
  ];
  let detailCalls = 0;
  const snapshot = { period: { startDate: '2025-12-15', endDate: '2026-12-14' }, rows, currency: 'USD' };
  const sandbox = {
    loadMonthlyCostTrend: async () => ({
      available: true,
      refreshed: false,
      stale: false,
      snapshot,
      rollupPeriod: snapshot.period,
      dailyRows: rows,
      monthlyCostTrend: { ready: true },
      asOf: '2026-12-14T12:00:00.000Z',
    }),
    querySubscriptionCostSnapshot: async () => { detailCalls += 1; throw new Error('must not query'); },
    persistDailyCostCache() {},
    COST_DAILY_ROLLUP_REFRESH_MS: 24 * 60 * 60 * 1000,
    throttleRemainingMs: () => 0,
    rgKey: value => String(value || '').toLowerCase(),
    round2: value => Math.round((Number(value) || 0) * 100) / 100,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadCostRows = loadCostRows;`, sandbox);

  const result = await sandbox.loadCostRows([], {
    startDate: '2026-11-01',
    endDate: '2026-11-02',
  }, true, {});

  assert.equal(detailCalls, 0);
  assert.equal(result.totalCost, 22);
  assert.deepEqual(JSON.parse(JSON.stringify(result.groupTotals)), [
    { name: 'rg-a', amount: 15, currency: 'USD' },
    { name: 'rg-b', amount: 7, currency: 'USD' },
  ]);
  assert.equal(result.resourceDetailsAvailable, false);
  assert.equal(result.costAvailable, true);
  assert.equal(result.monthlyTrendAvailable, true);
  const outsideCoverage = await sandbox.loadCostRows([], {
    startDate: '2024-11-01',
    endDate: '2024-11-02',
  }, true, {});
  assert.equal(outsideCoverage.costAvailable, false);
  assert.equal(outsideCoverage.totalCost, null);
});

test('detailed cost enrichment is attempted at most once per daily rollup refresh', async () => {
  const start = source.indexOf('async function loadCostRows(');
  const end = source.indexOf('\nfunction parseCostRows(', start);
  const snapshot = {
    period: { startDate: '2025-12-15', endDate: '2026-12-14' },
    rows: [{ date: '2026-12-01', resourceGroup: 'rg-a', amount: 12, currency: 'USD' }],
  };
  let refreshed = true;
  let detailCalls = 0;
  const sandbox = {
    loadMonthlyCostTrend: async () => ({
      available: true,
      refreshed: refreshed,
      stale: false,
      snapshot,
      rollupPeriod: snapshot.period,
      dailyRows: snapshot.rows,
      monthlyCostTrend: { ready: true },
      asOf: '2026-12-14T12:00:00.000Z',
    }),
    querySubscriptionCostSnapshot: async () => {
      detailCalls += 1;
      return { costRows: [], totalCost: 12, groupTotals: [], currency: 'USD' };
    },
    persistDailyCostCache() {},
    COST_DAILY_ROLLUP_REFRESH_MS: 24 * 60 * 60 * 1000,
    throttleRemainingMs: () => 0,
    rgKey: value => String(value || '').toLowerCase(),
    round2: value => Math.round((Number(value) || 0) * 100) / 100,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadCostRows = loadCostRows;`, sandbox);

  const first = await sandbox.loadCostRows(['rg-a'], { startDate: '2026-12-01', endDate: '2026-12-07' }, false, {});
  refreshed = false;
  const second = await sandbox.loadCostRows(['rg-a'], { startDate: '2026-12-08', endDate: '2026-12-14' }, false, {});

  assert.equal(first.resourceDetailsAvailable, true);
  assert.equal(second.resourceDetailsAvailable, false);
  assert.equal(detailCalls, 1);
});

test('daily rollup is persisted and reused until its next refresh window', async () => {
  const start = source.indexOf('function isDailyCostRollupFresh(');
  const end = source.indexOf('\nfunction costDetailsRetryDelayMs(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const queryCalls = [];
  let persisted = 0;
  const sandbox = {
    INCLUDE_ALL_RESOURCE_GROUPS: true,
    COST_DAILY_ROLLUP_REFRESH_MS: 24 * 60 * 60 * 1000,
    MAX_STALE_DAILY_ROLLUP_AGE_MS: 7 * 24 * 60 * 60 * 1000,
    COST_MONTHLY_TREND_RETRY_MS: 60 * 1000,
    monthlyCostTrendSnapshots: new Map(),
    monthlyCostTrendRequests: new Map(),
    monthlyCostTrendLastAttempts: new Map(),
    dailyCostRollupSnapshots: new Map(),
    cache: new Map(),
    lastSuccessful: new Map(),
    uniqueResourceGroups: groups => groups || [],
    rgKey: value => String(value || '').toLowerCase(),
    throttleRemainingMs: () => 0,
    defaultDailyCostRollupPeriod: () => ({ startDate: '2025-12-15', endDate: '2026-12-14' }),
    defaultMonthlyCostTrendPeriod: () => ({ startDate: '2026-07-01', endDate: '2026-12-14' }),
    normalizeCostDate: value => String(value || '').slice(0, 10),
    round2: value => Math.round((Number(value) || 0) * 100) / 100,
    querySubscriptionDailySnapshot: async (_groups, period) => {
      queryCalls.push(period);
      return [{ date: '2026-12-14', amount: 12, currency: 'USD' }];
    },
    cleanAzureError: error => error.message,
    isCostThrottleError: () => false,
    persistDailyCostCache: () => { persisted += 1; },
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadTrend = loadMonthlyCostTrend;`, sandbox);

  const first = await sandbox.loadTrend(['rg-a'], true);
  const second = await sandbox.loadTrend(['rg-a'], true);

  assert.equal(queryCalls.length, 1);
  assert.equal(queryCalls[0].startDate, '2025-12-15');
  assert.equal(first.monthlyCostTrend.ready, true);
  assert.equal(second.monthlyCostTrend.ready, true);
  assert.equal(first.dailyRows[0].amount, 12);
  assert.equal(persisted, 1);
});

test('a cached six-month trend is included when a requested range has no cost snapshot', () => {
  const start = source.indexOf('function monthlyCostTrendScopeKey(');
  const end = source.indexOf('\nasync function loadMonthlyCostTrend(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const trend = {
    ready: true,
    rows: [{ month: '2026-12', amount: 12 }],
    asOf: '2026-12-14T12:00:00.000Z',
    scopeKey: '*',
  };
  const sandbox = {
    INCLUDE_ALL_RESOURCE_GROUPS: true,
    monthlyCostTrendSnapshots: new Map(),
    cache: new Map([['previous-range', { data: {
      monthlyCostTrend: trend,
      resourceGroups: [],
      allSubscriptionResourceGroups: true,
    } }]]),
    lastSuccessful: new Map(),
    uniqueResourceGroups: groups => groups || [],
    rgKey: value => String(value || '').toLowerCase(),
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.attachTrend = withLatestMonthlyCostTrend;`, sandbox);

  const result = sandbox.attachTrend({
    period: { startDate: '2026-12-01', endDate: '2026-12-14' },
    allSubscriptionResourceGroups: true,
    costAvailable: false,
  });

  assert.equal(result.monthlyCostTrend.rows[0].month, '2026-12');
});

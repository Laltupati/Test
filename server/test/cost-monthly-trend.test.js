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

test('selected-period cost loading makes one Cost Management query', async () => {
  const start = source.indexOf('async function loadCostRows(');
  const end = source.indexOf('\nfunction parseCostRows(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  let dailyCalls = 0;
  const sandbox = {
    querySubscriptionCostSnapshot: async () => ({
      costRows: [], totalCost: 42, groupTotals: [], currency: 'USD',
    }),
    querySubscriptionDailySnapshot: async () => { dailyCalls += 1; return []; },
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadCostRows = loadCostRows;`, sandbox);

  const result = await sandbox.loadCostRows([], {
    startDate: '2026-11-01',
    endDate: '2026-12-14',
  }, true);

  assert.equal(dailyCalls, 0);
  assert.equal(result.totalCost, 42);
  assert.equal(result.costAvailable, true);
  assert.equal(result.monthlyTrendAvailable, false);
  assert.equal(result.monthlyTrendAttempted, false);
});

test('monthly trend is shared across ranges and queried only once while fresh', async () => {
  const start = source.indexOf('function monthlyCostTrendScopeKey(');
  const end = source.indexOf('\nfunction costDetailsRetryDelayMs(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const queryCalls = [];
  const sandbox = {
    INCLUDE_ALL_RESOURCE_GROUPS: true,
    COST_MONTHLY_TREND_CACHE_TTL_MS: 24 * 60 * 60 * 1000,
    COST_MONTHLY_TREND_RETRY_MS: 60 * 1000,
    monthlyCostTrendSnapshots: new Map(),
    monthlyCostTrendRequests: new Map(),
    monthlyCostTrendLastAttempts: new Map(),
    cache: new Map(),
    lastSuccessful: new Map(),
    uniqueResourceGroups: groups => groups || [],
    rgKey: value => String(value || '').toLowerCase(),
    throttleRemainingMs: () => 0,
    defaultMonthlyCostTrendPeriod: () => ({ startDate: '2026-07-01', endDate: '2026-12-14' }),
    querySubscriptionDailySnapshot: async (_groups, period) => {
      queryCalls.push(period);
      return [{ date: '2026-12-14', amount: 12, currency: 'USD' }];
    },
    buildMonthlyCostTrend: rows => ({
      ready: true,
      rows,
      currency: 'USD',
      period: { startDate: '2026-07-01', endDate: '2026-12-14' },
      asOf: new Date().toISOString(),
    }),
    cleanAzureError: error => error.message,
    isCostThrottleError: () => false,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadTrend = loadMonthlyCostTrend;`, sandbox);

  const first = await sandbox.loadTrend(['rg-a'], true);
  const second = await sandbox.loadTrend(['rg-a'], true);

  assert.equal(queryCalls.length, 1);
  assert.equal(queryCalls[0].startDate, '2026-07-01');
  assert.equal(first.monthlyCostTrend.ready, true);
  assert.equal(second.monthlyCostTrend.ready, true);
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


// Additional regression coverage for the incidents observed in Usage & Cost.
// These tests verify behavior; they do not change the Azure API implementation.
test('six-month trend excludes values outside the requested six-month window', () => {
  const { buildMonthlyCostTrend } = getTrendHelpers();
  const now = new Date('2026-12-14T12:00:00Z');
  const result = buildMonthlyCostTrend([
    { date: '2026-06-30', amount: 900 },
    { date: '2026-07-01', amount: 5 },
    { date: '2026-12-14', amount: 7 },
    { date: '2026-12-15', amount: 800 },
  ], 'USD', now.toISOString(), now);
  assert.equal(result.rows.length, 6);
  assert.equal(result.rows.reduce((sum, row) => sum + row.amount, 0), 12);
  assert.equal(result.rows[0].month, '2026-07');
  assert.equal(result.rows[5].month, '2026-12');
});

test('monthly aggregation sums multiple daily charges in the same month', () => {
  const { buildMonthlyCostTrend } = getTrendHelpers();
  const now = new Date('2026-12-14T12:00:00Z');
  const result = buildMonthlyCostTrend([
    { date: '2026-11-01', amount: 20.15 },
    { date: '2026-11-01', amount: 30.25 },
    { date: '2026-11-29', amount: 10.10 },
  ], 'USD', now.toISOString(), now);
  assert.equal(result.rows.find(row => row.month === '2026-11').amount, 60.5);
  assert.equal(result.currency, 'USD');
});

test('monthly trend period handles January year rollover', () => {
  const { defaultMonthlyCostTrendPeriod } = getTrendHelpers();
  assert.deepEqual(
    JSON.parse(JSON.stringify(defaultMonthlyCostTrendPeriod(new Date('2027-01-10T12:00:00Z')))),
    { startDate: '2026-08-01', endDate: '2027-01-10' },
  );
});

test('empty monthly source currently produces a ready zero-only series (regression guard)', () => {
  const { buildMonthlyCostTrend } = getTrendHelpers();
  const now = new Date('2026-12-14T12:00:00Z');
  const result = buildMonthlyCostTrend([], 'USD', now.toISOString(), now);
  assert.equal(result.rows.length, 6);
  assert.ok(result.rows.every(row => row.amount === 0));
  // This test documents an implementation gap: the caller must validate
  // source completeness before treating this series as verified Azure data.
  assert.equal(result.ready, true);
});

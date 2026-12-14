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
  vm.runInNewContext(`${source.slice(start, end)}\nthis.helpers = { defaultMonthlyCostTrendPeriod, costDailyQueryPeriod, buildMonthlyCostTrend };`, sandbox);
  return sandbox.helpers;
}

test('daily query period covers both the rolling six months and selected range', () => {
  const { costDailyQueryPeriod } = getTrendHelpers();
  const now = new Date('2026-12-14T12:00:00Z');

  assert.deepEqual(
    JSON.parse(JSON.stringify(costDailyQueryPeriod({
      startDate: '2026-11-01',
      endDate: '2026-12-14',
    }, now))),
    {
      startDate: '2026-07-01',
      endDate: '2026-12-14',
      from: '2026-07-01T00:00:00.000Z',
      to: '2026-12-15T00:00:00.000Z',
      days: 167,
    },
  );
  assert.equal(costDailyQueryPeriod({
    startDate: '2025-12-01',
    endDate: '2026-11-30',
  }, now).startDate, '2025-12-01');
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

test('loadCostRows reuses one widened daily query and retains primary totals when trend query is throttled', async () => {
  const start = source.indexOf('async function loadCostRows(');
  const end = source.indexOf('\nfunction parseCostRows(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const calls = [];
  const sandbox = {
    querySubscriptionCostSnapshot: async () => ({
      costRows: [], totalCost: 42, groupTotals: [], currency: 'USD',
    }),
    querySubscriptionDailySnapshot: async (_groups, period) => {
      calls.push(period);
      const error = new Error('throttled');
      error.code = 'COST_THROTTLED';
      throw error;
    },
    costDailyQueryPeriod: period => ({
      startDate: '2026-07-01',
      endDate: '2026-12-14',
      selectedPeriod: period,
    }),
    sleep: async () => {},
    isCostThrottleError: error => error.code === 'COST_THROTTLED',
    cleanAzureError: error => error.message,
    tryCostDetailsReportFallback: async () => null,
    defaultMonthlyCostTrendPeriod: () => ({ startDate: '2026-07-01', endDate: '2026-12-14' }),
    throttleRemainingMs: () => 0,
    round2: value => Math.round((Number(value) || 0) * 100) / 100,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadCostRows = loadCostRows;`, sandbox);

  const result = await sandbox.loadCostRows([], {
    startDate: '2026-11-01',
    endDate: '2026-12-14',
  }, true);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].startDate, '2026-07-01');
  assert.equal(result.totalCost, 42);
  assert.equal(result.costAvailable, true);
  assert.equal(result.monthlyTrendAvailable, false);
  assert.equal(result.monthlyTrendAttempted, true);
});

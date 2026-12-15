const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');

test('Azure throttle diagnostics include the response reason and request ID', () => {
  const start = source.indexOf('function cleanAzureError(');
  const end = source.indexOf('\nasync function fetchAzure(', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = {
    isCostThrottleError: error => Number(error?.status) === 429,
    throttleRemainingMs: () => 118000,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.cleanAzureError = cleanAzureError;`, sandbox);

  const message = sandbox.cleanAzureError({
    status: 429,
    azureBody: JSON.stringify({
      error: { code: 'CostQueryThrottled', message: 'Subscription query quota exceeded.' },
    }),
    azureRequestId: 'request-123',
  });

  assert.match(message, /CostQueryThrottled: Subscription query quota exceeded/);
  assert.match(message, /Request ID: request-123/);
  assert.match(message, /about 2 minutes/);
});

test('a local throttle cooldown serves cached daily-rollup totals without another Cost Management query', async () => {
  const start = source.indexOf('async function loadCostRows(');
  const end = source.indexOf('\nasync function queryCostByResource(', start);
  assert.ok(start >= 0 && end > start);
  let costQueryCalls = 0;
  let fallbackCalls = 0;
  const sandbox = {
    loadMonthlyCostTrend: async () => ({
      available: true,
      refreshed: false,
      stale: true,
      throttled: true,
      retryAfterSeconds: 117,
      rollupPeriod: { startDate: '2025-11-30', endDate: '2026-11-30' },
      dailyRows: [{ date: '2026-01-01', resourceGroup: 'rg-a', amount: 42, currency: 'USD' }],
      monthlyCostTrend: { ready: true },
      asOf: '2026-11-30T12:00:00.000Z',
      snapshot: { currency: 'USD', period: { startDate: '2025-11-30', endDate: '2026-11-30' } },
    }),
    querySubscriptionCostSnapshot: async () => { costQueryCalls += 1; throw new Error('unexpected Cost Management query'); },
    isCostThrottleError: error => Number(error?.status) === 429,
    cleanAzureError: () => 'throttled',
    throttleRemainingMs: () => 117000,
    COST_DAILY_ROLLUP_REFRESH_MS: 24 * 60 * 60 * 1000,
    rgKey: value => String(value || '').toLowerCase(),
    round2: value => Math.round((Number(value) || 0) * 100) / 100,
    tryCostDetailsReportFallback: async () => {
      fallbackCalls += 1;
      return { costAvailable: false };
    },
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadCostRows = loadCostRows;`, sandbox);

  const result = await sandbox.loadCostRows([], {
    startDate: '2025-12-01',
    endDate: '2026-11-30',
  }, true);

  assert.equal(result.source, 'subscription-daily-rollup');
  assert.equal(result.costAvailable, true);
  assert.equal(result.totalCost, 42);
  assert.equal(result.throttled, true);
  assert.equal(result.retryAfterSeconds, 117);
  assert.equal(costQueryCalls, 0);
  assert.equal(fallbackCalls, 0);
});

test('Cost Details fallback splits cross-month ranges and reuses completed month reports', async () => {
  const helperStart = source.indexOf('function costDetailsJobKey(');
  const helperEnd = source.indexOf('\nfunction costDetailsRetryDelayMs(', helperStart);
  const fallbackStart = source.indexOf('async function tryCostDetailsReportFallback(');
  const fallbackEnd = source.indexOf('\nloadPersistentCostCache();', fallbackStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart && fallbackStart >= 0 && fallbackEnd > fallbackStart);

  const requestedMonths = [];
  const sandbox = {
    CACHE_TTL_MS: 300000,
    MAX_STALE_COST_AGE_MS: 20 * 60 * 1000,
    costDetailsCompletedReports: new Map(),
    rgKey: value => String(value).toLowerCase(),
    costDetailsJobKey: period => `${period.startDate}|${period.endDate}`,
    tryCostDetailsReportMonth: async (_groups, period) => {
      requestedMonths.push([period.startDate, period.endDate]);
      return {
        costAvailable: true,
        detailRows: [{ date: period.startDate, amount: 1 }],
      };
    },
    aggregateCostDetailsRows: rows => ({ costAvailable: true, detailRows: rows }),
  };
  vm.runInNewContext(
    `${source.slice(helperStart, helperEnd)}\n${source.slice(fallbackStart, fallbackEnd)}\nthis.tryCostDetailsReportFallback = tryCostDetailsReportFallback;`,
    sandbox,
  );

  const period = { startDate: '2026-11-01', endDate: '2026-12-14' };
  const first = await sandbox.tryCostDetailsReportFallback(['rg-a'], period, true);
  const second = await sandbox.tryCostDetailsReportFallback(['rg-a'], period, true);

  assert.deepEqual(requestedMonths, [
    ['2026-11-01', '2026-11-30'],
    ['2026-12-01', '2026-12-14'],
  ]);
  assert.equal(first.detailRows.length, 2);
  assert.equal(second.detailRows.length, 2);
  assert.equal(requestedMonths.length, 2);
});

test('LLM meter queries run only when the LLM billing view is requested', async () => {
  const start = source.indexOf('async function loadLlmMeterRows(');
  const end = source.indexOf('\nfunction mergeMetricResponses(', start);
  assert.ok(start >= 0 && end > start);
  let queryCalls = 0;
  const sandbox = {
    throttleRemainingMs: () => 0,
    COST_DAILY_ROLLUP_REFRESH_MS: 24 * 60 * 60 * 1000,
    persistDailyCostCache() {},
    querySubscriptionLlmMeterCost: async () => {
      queryCalls += 1;
      return [{ meter: 'token-meter' }];
    },
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadLlmMeterRows = loadLlmMeterRows;`, sandbox);

  const costLoad = { rollupSnapshot: {}, dailyRollupRefreshed: true, throttled: false };
  const period = { startDate: '2026-12-01', endDate: '2026-12-14' };
  const resourceViewRows = await sandbox.loadLlmMeterRows([], period, false, costLoad, {});
  const llmViewRows = await sandbox.loadLlmMeterRows([], period, false, costLoad, { includeLlmBilling: true });

  assert.equal(resourceViewRows.length, 0);
  assert.equal(llmViewRows.length, 1);
  assert.equal(queryCalls, 1);
});

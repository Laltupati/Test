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

test('a local throttle cooldown does not issue a Cost Details fallback request', async () => {
  const start = source.indexOf('async function loadCostRows(');
  const end = source.indexOf('\nasync function queryCostByResource(', start);
  assert.ok(start >= 0 && end > start);
  let fallbackCalls = 0;
  const sandbox = {
    querySubscriptionCostSnapshot: async () => {
      const error = new Error('cooldown');
      error.status = 429;
      error.code = 'COST_THROTTLED';
      throw error;
    },
    isCostThrottleError: error => Number(error?.status) === 429,
    cleanAzureError: () => 'The request was skipped during the server-side throttle cooldown.',
    throttleRemainingMs: () => 117000,
    tryCostDetailsReportFallback: async () => {
      fallbackCalls += 1;
      return { costAvailable: true };
    },
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadCostRows = loadCostRows;`, sandbox);

  const result = await sandbox.loadCostRows([], {
    startDate: '2025-12-01',
    endDate: '2026-11-30',
  }, true);

  assert.equal(result.source, 'throttled');
  assert.equal(result.costAvailable, false);
  assert.equal(result.retryAfterSeconds, 117);
  assert.equal(fallbackCalls, 0);
});

test('LLM meter queries run only when the LLM billing view is requested', async () => {
  const start = source.indexOf('async function loadLlmMeterRows(');
  const end = source.indexOf('\nfunction mergeMetricResponses(', start);
  assert.ok(start >= 0 && end > start);
  let queryCalls = 0;
  const sandbox = {
    sleep: async () => {},
    throttleRemainingMs: () => 0,
    querySubscriptionLlmMeterCost: async () => {
      queryCalls += 1;
      return [{ meter: 'token-meter' }];
    },
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.loadLlmMeterRows = loadLlmMeterRows;`, sandbox);

  const costLoad = { detailRows: [], throttled: false };
  const period = { startDate: '2026-12-01', endDate: '2026-12-14' };
  const resourceViewRows = await sandbox.loadLlmMeterRows([], period, false, costLoad, {});
  const llmViewRows = await sandbox.loadLlmMeterRows([], period, false, costLoad, { includeLlmBilling: true });

  assert.equal(resourceViewRows.length, 0);
  assert.equal(llmViewRows.length, 1);
  assert.equal(queryCalls, 1);
});

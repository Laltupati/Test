const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');
const start = source.indexOf('async function loadCostRows(');
const end = source.indexOf('\nasync function queryCostByResource(', start);
assert.ok(start >= 0 && end > start);

function createLoader(reportResult) {
  const sandbox = {
    tryCostDetailsReportFallback: async () => reportResult,
    querySubscriptionCostSnapshot: async () => {
      throw new Error('Interactive Cost Management Query must not run in report-only mode.');
    },
  };
  vm.runInNewContext(
    `${source.slice(start, end)}\nthis.loadCostRows = loadCostRows;`,
    sandbox,
  );
  return sandbox.loadCostRows;
}

test('report-only cost loading reads the Azure Cost Details report without a live query', async () => {
  const report = { costAvailable: true, source: 'cost-details-report', totalCost: 42, costRows: [], dailyRows: [] };
  const loadCostRows = createLoader(report);

  const result = await loadCostRows([], { startDate: '2026-12-01', endDate: '2026-12-14' }, true, { costReportOnly: true });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { ...report, resourceDetailsAvailable: true });
});

test('report-only cost loading preserves pending report retry information', async () => {
  const loadCostRows = createLoader({ pending: true, retryAfterSeconds: 12 });
  const result = await loadCostRows([], { startDate: '2026-12-01', endDate: '2026-12-14' }, true, { costReportOnly: true });

  assert.equal(result.source, 'cost-details-pending');
  assert.equal(result.costDetailsPending, true);
  assert.equal(result.retryAfterSeconds, 12);
});

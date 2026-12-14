const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');
const start = source.indexOf('async function getCostIntelligence(');
const end = source.indexOf('\nasync function getCostSummary(', start);
assert.ok(start >= 0 && end > start);

function createCostReader(savedSnapshot = null) {
  const scheduled = [];
  const sandbox = {
    SUBSCRIPTION_ID: 'test-subscription',
    COST_BACKGROUND_REFRESH_AFTER_MS: 10 * 60 * 1000,
    normalizePeriod: options => ({
      startDate: options.startDate,
      endDate: options.endDate,
      days: 365,
      label: `${options.startDate} to ${options.endDate}`,
    }),
    findCachedCostSnapshot: () => savedSnapshot,
    scheduleBackgroundCostRefresh: (...args) => scheduled.push(args),
    staleCostSnapshot: data => ({ ...data, stale: true, partial: true }),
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

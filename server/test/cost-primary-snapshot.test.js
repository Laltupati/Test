const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');
const start = source.indexOf('function cachePrimaryCostSnapshot(');
const end = source.indexOf('\nasync function getCostIntelligence(', start);
assert.ok(start >= 0 && end > start);

test('primary Azure cost data is cached before resource inventory finishes', () => {
  const cached = new Map();
  const successful = new Map();
  const persisted = [];
  const sandbox = {
    cache: { set: (key, entry) => cached.set(key, entry) },
    lastSuccessful: { set: (key, data) => successful.set(key, data) },
    persistSuccessfulCostCache: (...args) => persisted.push(args),
    round2: value => Math.round(Number(value) * 100) / 100,
    roundPct: value => Math.round(Number(value) * 10) / 10,
    normalizeCostDate: value => String(value).slice(0, 10),
    mergeDailyTrend: rows => rows.flat(),
    throttleRemainingMs: () => 0,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.cachePrimaryCostSnapshot = cachePrimaryCostSnapshot;`, sandbox);

  const period = {
    startDate: '2026-11-01',
    endDate: '2026-11-02',
    days: 2,
    label: '2026-11-01 to 2026-11-02',
  };
  sandbox.cachePrimaryCostSnapshot('cost-key', period, ['app-rg'], true, {
    source: 'subscription-daily-rollup',
    costAvailable: true,
    resourceDetailsAvailable: true,
    totalCost: 17.5,
    currency: 'USD',
    availableThrough: '2026-11-02',
    groupTotals: [{ name: 'app-rg', amount: 17.5 }],
    dailyRows: [
      { date: '2026-11-01', amount: 8, currency: 'USD' },
      { date: '2026-11-02', amount: 9.5, currency: 'USD' },
    ],
  });

  const snapshot = cached.get('cost-key').data;
  assert.equal(snapshot.totalCost, 17.5);
  assert.equal(snapshot.costAvailable, true);
  assert.equal(snapshot.costRefreshPending, true);
  assert.equal(snapshot.dailyCost.length, 2);
  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.costQuerySource, 'subscription-daily-rollup');
  assert.equal(successful.get('cost-key'), snapshot);
  assert.equal(persisted.length, 1);
});

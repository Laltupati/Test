'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-'));
process.env.AZURE_COST_DAILY_LEDGER_FILE = path.join(temp, 'ledger.json');
const ledger = require('../costDailyLedger');
const snapshot = {
  costAvailable: true, totalCost: 30, currency: 'USD', asOf: '2026-12-16T00:00:00Z',
  period: { startDate: '2026-12-01', endDate: '2026-12-03' },
  resourceGroups: [], allSubscriptionResourceGroups: true,
  dailyCost: [{date:'2026-12-01',amount:10},{date:'2026-12-02',amount:15},{date:'2026-12-03',amount:5}],
};
test('ingests reconciled days and aggregates an overlapping historical range', () => {
  assert.equal(ledger.ingest('sub1', snapshot), true);
  assert.equal(ledger.get('sub1', {startDate:'2026-12-02',endDate:'2026-12-03'}, [], true).totalCost,20);
});
test('does not invent missing days or cross subscription scopes', () => {
  assert.equal(ledger.get('sub1', {startDate:'2026-12-01',endDate:'2026-12-04'}, [], true),null);
  assert.equal(ledger.get('sub2', {startDate:'2026-12-01',endDate:'2026-12-03'}, [], true),null);
});
test('rejects totals that do not reconcile with daily amounts', () => {
  assert.equal(ledger.ingest('sub1', {...snapshot,totalCost:31}),false);
});
test('persists and restores validated records', () => {
  delete require.cache[require.resolve('../costDailyLedger')];
  const restored = require('../costDailyLedger');
  assert.equal(restored.get('sub1', {startDate:'2026-12-01',endDate:'2026-12-03'}, [], true).totalCost,30);
});

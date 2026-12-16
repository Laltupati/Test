const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');
const start = source.indexOf('function normalizePeriod(');
const end = source.indexOf('\nfunction customTimeframe(', start);
assert.ok(start >= 0 && end > start);

const fixedNow = '2026-12-14T12:00:00.000Z';
const FixedDate = class extends Date {
  constructor(...args) { super(...(args.length ? args : [fixedNow])); }
  static now() { return Date.parse(fixedNow); }
};
const sandbox = { Date: FixedDate, startOfCurrentMonthUtc: () => '2026-12-01' };
vm.runInNewContext(`${source.slice(start, end)}\nthis.normalizePeriod = normalizePeriod;`, sandbox);

test('default Azure cost query uses the current month through previous day', () => {
  const period = sandbox.normalizePeriod({});
  assert.equal(period.startDate, '2026-12-01');
  assert.equal(period.endDate, '2026-12-13');
  assert.equal(period.days, 13);
});

test('Azure cost query accepts a 12-month historical range', () => {
  const period = sandbox.normalizePeriod({ start: '2025-12-01', end: '2026-11-30' });
  assert.equal(period.startDate, '2025-12-01');
  assert.equal(period.endDate, '2026-11-30');
  assert.equal(period.days, 365);
});

test('Azure cost query rejects ranges longer than 366 days', () => {
  assert.throws(
    () => sandbox.normalizePeriod({ start: '2023-12-01', end: '2024-12-01' }),
    /cannot exceed 366 days/,
  );
});

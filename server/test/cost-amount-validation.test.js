const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'costMetrics.js'), 'utf8');

test('Azure cost parsing rejects missing amounts instead of silently turning them into zero', () => {
  const numberStart = source.indexOf('function parseCostNumber(');
  const numberEnd = source.indexOf('\nfunction normalizeCostDate(', numberStart);
  const rowsStart = source.indexOf('function parseCostRows(');
  const rowsEnd = source.indexOf('\nasync function queryCostByResource(', rowsStart);
  assert.ok(numberStart >= 0 && numberEnd > numberStart);
  assert.ok(rowsStart >= 0 && rowsEnd > rowsStart);

  const sandbox = {
    firstField: (row, names) => {
      for (const name of names) {
        const key = Object.keys(row).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
        if (key && row[key] !== '' && row[key] != null) return row[key];
      }
      return null;
    },
    normalizeCostDate: () => '',
    rgKey: (value) => String(value || '').toLowerCase(),
    rgNameFromResourceId: () => null,
  };
  const normalizerStart = source.indexOf('function normalizeCostDetailsRows(');
  const normalizerEnd = source.indexOf('\nfunction aggregateCostDetailsRows(', normalizerStart);
  assert.ok(normalizerStart >= 0 && normalizerEnd > normalizerStart);

  vm.runInNewContext(
    `${source.slice(numberStart, numberEnd)}\n${source.slice(normalizerStart, normalizerEnd)}\n${source.slice(rowsStart, rowsEnd)}\nthis.normalizeRows = normalizeCostDetailsRows;\nthis.readRows = parseCostRows;`,
    sandbox,
  );

  assert.equal(sandbox.normalizeRows([{ CostInBillingCurrency: '0' }], [], true)[0].amount, 0);
  assert.throws(
    () => sandbox.normalizeRows([{ ResourceId: '/subscriptions/test/resourceGroups/demo/resource' }], [], true),
    /without a valid ActualCost amount/,
  );
  assert.throws(
    () => sandbox.readRows({ properties: { columns: [{ name: 'ResourceId' }], rows: [] } }),
    /did not include a PreTaxCost or Cost column/,
  );
});

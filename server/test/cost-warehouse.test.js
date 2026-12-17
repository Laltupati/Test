const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

// Isolated state + stubbed credentials so no real Azure call is possible.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-wh-'));
process.env.AZURE_SUBSCRIPTION_ID = 'sub-test';
process.env.AZURE_COST_WAREHOUSE_MONTH_GAP_MS = '0';
process.env.AZURE_COST_WAREHOUSE_THROTTLE_BASE_MS = '10';
process.env.AZURE_COST_WAREHOUSE_FILE = path.join(tmp, 'wh.json.gz');
process.env.AZURE_COST_CACHE_FILE = path.join(tmp, 'cache.json');
process.env.AZURE_COST_THROTTLE_FILE = path.join(tmp, 'throttle.json');
process.env.AZURE_COST_DETAILS_STATE_FILE = path.join(tmp, 'details.json');
process.env.AZURE_COST_DAILY_LEDGER_FILE = path.join(tmp, 'ledger.json');
process.env.AZURE_COST_COLLECTION_JOBS_FILE = path.join(tmp, 'jobs.json');
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === './azureCredential') return { getAccessToken: async () => ({ token: 'token' }) };
  return origLoad.call(this, request, ...rest);
};

const warehouse = require('../costWarehouse');
const costMetrics = require('../costMetrics');

const urls = [];
global.fetch = async url => {
  urls.push(String(url));
  const u = String(url).toLowerCase();
  const value = /\/resourcegroups\?/.test(u) ? [{ name: 'rg-app' }, { name: 'rg-ai' }] : [];
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ value }), text: async () => '' };
};

function iso(d) { return d.toISOString().slice(0, 10); }
function windowMonths() {
  const now = new Date();
  const out = [];
  for (let i = 5; i >= 0; i -= 1) out.push(iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))).slice(0, 7));
  return out;
}
function seed(months) {
  const today = iso(new Date());
  for (const m of months) {
    const { startDate, endDate } = warehouse.monthBounds(m);
    const rows = [];
    for (let d = new Date(`${startDate}T00:00:00Z`); iso(d) <= (endDate < today ? endDate : today); d = new Date(d.getTime() + 86400000)) {
      rows.push({ date: iso(d), resourceGroup: 'rg-app', resourceId: '/subscriptions/s/resourceGroups/rg-app/providers/Microsoft.Web/sites/app1',
        serviceName: 'Azure App Service', meter: 'P1v3', amount: 10, currency: 'USD', resourceLocation: 'eastus' });
      rows.push({ date: iso(d), resourceGroup: 'rg-ai', resourceId: '/subscriptions/s/resourceGroups/rg-ai/providers/Microsoft.CognitiveServices/accounts/oai1',
        serviceName: 'Foundry Models', meter: 'gpt-4o Input Tokens', amount: 2.5, currency: 'USD', resourceLocation: 'eastus' });
    }
    warehouse.putMonth(m, rows, 'test');
  }
}

test('warehouse compacts duplicate rows and persists gzip', () => {
  warehouse._reset();
  warehouse.putMonth('2026-01', [
    { date: '2026-01-02', resourceGroup: 'A', resourceId: '/x', serviceName: 'S', meter: 'm', amount: 1, currency: 'USD' },
    { date: '2026-01-02', resourceGroup: 'a', resourceId: '/X', serviceName: 'S', meter: 'm', amount: 2, currency: 'USD' },
  ], 't');
  const hit = warehouse.query({ startDate: '2026-01-01', endDate: '2026-01-31' });
  assert.equal(hit.detailRows.length, 1);
  assert.equal(hit.detailRows[0].amount, 3);
  assert.ok(fs.existsSync(process.env.AZURE_COST_WAREHOUSE_FILE));
  assert.equal(warehouse.query({ startDate: '2025-12-01', endDate: '2026-01-31' }), null, 'missing month => not covered');
});

test('any range inside the stored window is answered locally with zero Cost Management calls', async () => {
  warehouse._reset();
  seed(windowMonths());
  urls.length = 0;
  const months = windowMonths();
  const ranges = [
    { startDate: `${months[0]}-01`, endDate: `${months[0]}-28` },
    { startDate: `${months[1]}-10`, endDate: `${months[3]}-05` },
    { startDate: `${months[0]}-01`, endDate: iso(new Date()) }, // full 6 months
  ];
  for (const r of ranges) {
    const out = await costMetrics.getCostIntelligence([], { ...r, backgroundCostRefreshOnly: true });
    assert.equal(out.costAvailable, true, JSON.stringify(r));
    assert.equal(out.costQuerySource, 'cost-warehouse');
    assert.equal(out.throttled, false);
    assert.equal(out.stale, false);
    const days = Math.round((Date.parse(r.endDate) - Date.parse(r.startDate)) / 86400000) + 1;
    assert.equal(out.totalCost, Math.round(days * 12.5 * 100) / 100);
    assert.equal(out.dailyCost.length, days);
    assert.ok(out.byService.length >= 2);
    assert.ok(out.monthlyCostTrend?.ready);
    assert.equal(out.monthlyCostTrend.rows.length, 6);
    assert.ok(out.llm.totalCost > 0, 'LLM billing is available from stored meter rows');
  }
  assert.equal(urls.filter(u => /CostManagement/i.test(u)).length, 0, 'no Cost Management request may be made');
});

test('ranges that include an uncollected month return pending, never an on-demand Azure query', async () => {
  warehouse._reset();
  const months = windowMonths();
  seed(months.slice(-2)); // only the two newest months
  costMetrics.startCostWarehouse(); // activates warehouse-only mode (sync timer is unref'd)
  urls.length = 0;
  const ok = await costMetrics.getCostIntelligence([], { startDate: `${months[4]}-01`, endDate: iso(new Date()), backgroundCostRefreshOnly: true });
  assert.equal(ok.costAvailable, true);
  const pending = await costMetrics.getCostIntelligence([], { startDate: `${months[0]}-01`, endDate: iso(new Date()), backgroundCostRefreshOnly: true });
  assert.equal(pending.costAvailable, false);
  assert.equal(pending.costRefreshPending, true);
  assert.equal(pending.throttled, false);
  assert.match(pending.warnings[0], /2 of 6 months/);
  assert.equal(urls.filter(u => /CostManagement/i.test(u)).length, 0);
});

test('background sync fills all six months from Cost Details reports, then any range is local', async () => {
  warehouse._reset();
  const months = windowMonths();
  const posts = [];
  const csvFor = (start) => {
    const rows = ['Date,ResourceGroup,ResourceId,ServiceName,MeterName,CostInBillingCurrency,BillingCurrency,ResourceLocation,ResourceType'];
    for (let d = 1; d <= 3; d += 1) rows.push(`${start.slice(0, 8)}0${d},rg-app,/subscriptions/s/resourceGroups/rg-app/providers/Microsoft.Web/sites/app1,Azure App Service,P1v3,5,USD,eastus,microsoft.web/sites`);
    return rows.join('\n');
  };
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    urls.push(u);
    const res = (body, text) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => text ?? '' });
    if (/generateCostDetailsReport/.test(u)) {
      const start = JSON.parse(opts.body).timePeriod.start;
      posts.push(start);
      return res({ status: 'Completed', manifest: { blobs: [{ blobLink: `https://blob.test/${start}` }] } });
    }
    if (u.startsWith('https://blob.test/')) return res(null, csvFor(u.split('/').pop()));
    return res({ value: [] });
  };
  urls.length = 0;
  await costMetrics.runWarehouseCycle('test');
  assert.equal(posts.length, 6, 'one Cost Details report per month');
  assert.equal(warehouse.missingMonths({ startDate: `${months[0]}-01`, endDate: iso(new Date()) }).length, 0);
  assert.ok(warehouse.query({ startDate: `${months[0]}-01`, endDate: iso(new Date()) }).detailRows.length >= 18);
  // Second cycle: everything is fresh, so Azure must not be called again.
  posts.length = 0;
  await costMetrics.runWarehouseCycle('test');
  assert.equal(posts.length, 0);
});

test('a 429 "retry after 1 second" from Cost Details is retried in place and the month still loads', async () => {
  warehouse._reset();
  const months = windowMonths();
  let hits = 0;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    const res = (status, body, text) => ({ ok: status < 300, status, headers: { get: k => (k === 'retry-after' ? '1' : null) }, json: async () => body, text: async () => text ?? '' });
    if (/generateCostDetailsReport/.test(u)) {
      hits += 1;
      if (hits % 2 === 1) return res(429, null, '{"error":{"code":"429","message":"Too many requests. Please retry after 1 second(s)"}}');
      return res(200, { status: 'Completed', manifest: { blobs: [{ blobLink: 'https://blob.test/x' }] } });
    }
    if (u.startsWith('https://blob.test/')) return res(200, null, 'Date,ResourceGroup,ResourceId,ServiceName,MeterName,CostInBillingCurrency,BillingCurrency\n' + `${months[5]}-01,rg-app,/subscriptions/s/resourceGroups/rg-app/providers/Microsoft.Web/sites/a,App Service,P1,4,USD`);
    return res(200, { value: [] });
  };
  await costMetrics.runWarehouseCycle('test');
  assert.equal(warehouse.missingMonths({ startDate: `${months[0]}-01`, endDate: iso(new Date()) }).length, 0, 'all months stored despite alternating 429s');
});

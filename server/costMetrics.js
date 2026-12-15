/**
 * Azure Cost Intelligence for Admin > Usage & Cost.
 *
 * Supports multiple resource groups associated with GenAI Playground apps.
 * Data sources:
 *   - Azure Cost Management daily ActualCost rollup: persistent selected-period totals and trends.
 *   - Azure Cost Management compact query: optional, rate-limited resource/service detail enrichment.
 *   - Azure Resource Manager: resource inventory per resource group.
 *   - Azure Monitor Metrics: Azure OpenAI token/request/cache telemetry.
 *
 * Required:
 *   AZURE_SUBSCRIPTION_ID
 *
 * Resource-group discovery (first non-empty sources are merged):
 *   AZURE_COST_RESOURCE_GROUPS="rg-one,rg-two"
 *   AZURE_COST_RESOURCE_GROUP=<legacy single RG>
 *   useCase.azureResourceGroup / useCase.azureResources[].resourceGroup
 *   AZURE_APP_RESOURCE_MAP_JSON entries with resourceGroup/resourceGroups
 *
 * RBAC for the monitoring App Service managed identity:
 *   - Cost Management Reader on each monitored RG (or subscription)
 *   - Reader on each monitored RG
 *   - Monitoring Reader on Azure OpenAI resources (or containing RGs)
 */

const { getAccessToken } = require('./azureCredential');

const SUBSCRIPTION_ID = process.env.AZURE_SUBSCRIPTION_ID;
const LEGACY_RESOURCE_GROUP = process.env.AZURE_COST_RESOURCE_GROUP;
const BUDGET_NAME = process.env.AZURE_BUDGET_NAME;
const BUDGET_OVERRIDE = Number(process.env.AZURE_COST_MONTHLY_BUDGET || 0) || null;
const CACHE_TTL_MS = Number(process.env.AZURE_COST_CACHE_TTL_MS || 5 * 60 * 1000);
const MAX_STALE_COST_AGE_MS = 20 * 60 * 1000;
const COST_BACKGROUND_REFRESH_AFTER_MS = 10 * 60 * 1000;
const COST_MONTHLY_TREND_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const COST_MONTHLY_TREND_RETRY_MS = 60 * 1000;
const COST_DAILY_ROLLUP_REFRESH_MS = 24 * 60 * 60 * 1000;
const MAX_STALE_DAILY_ROLLUP_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const COST_THROTTLE_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
const COST_RETRY_ATTEMPTS = Math.max(1, Number(process.env.AZURE_COST_RETRY_ATTEMPTS || 2));
const COST_RETRY_BASE_MS = Math.max(500, Number(process.env.AZURE_COST_RETRY_BASE_MS || 3000));
const COST_THROTTLE_COOLDOWN_MS = Math.max(5 * 60 * 1000, Number(process.env.AZURE_COST_THROTTLE_COOLDOWN_MS || 10 * 60 * 1000));
const COST_API_VERSION = process.env.AZURE_COST_API_VERSION || '2025-03-01';
const COST_CACHE_FILE = process.env.AZURE_COST_CACHE_FILE || '/home/data/genai-playground-cost-cache.json';
const COST_DAILY_CACHE_FILE = process.env.AZURE_COST_DAILY_CACHE_FILE || '/home/data/genai-playground-daily-cost-cache.json';
const COST_THROTTLE_FILE = process.env.AZURE_COST_THROTTLE_FILE || '/home/data/genai-playground-cost-throttle.json';
const COST_DETAILS_API_VERSION = process.env.AZURE_COST_DETAILS_API_VERSION || '2025-03-01';
const COST_DETAILS_STATE_FILE = process.env.AZURE_COST_DETAILS_STATE_FILE || '/home/data/genai-playground-cost-details-state.json';
const COST_DETAILS_POLL_MIN_MS = Math.max(5000, Number(process.env.AZURE_COST_DETAILS_POLL_MIN_MS || 15000));
// By default, Usage & Cost covers the entire Azure subscription so new resource
// groups automatically appear without another App Service configuration change.
// Set AZURE_COST_INCLUDE_ALL_RESOURCE_GROUPS=false to restore configured-RG-only scope.
const INCLUDE_ALL_RESOURCE_GROUPS = String(process.env.AZURE_COST_INCLUDE_ALL_RESOURCE_GROUPS || 'true').toLowerCase() !== 'false';

const cache = new Map();
const lastSuccessful = new Map();
const backgroundCostRefreshes = new Map();
const backgroundCostResults = new Map();
const monthlyCostTrendSnapshots = new Map();
const monthlyCostTrendRequests = new Map();
const monthlyCostTrendLastAttempts = new Map();
const dailyCostRollupSnapshots = new Map();
const dailyCostRollupRequests = new Map();
let costThrottleUntil = 0;
let costThrottleFailureCount = 0;
const costDetailsJobs = new Map();
const costDetailsCompletedReports = new Map();

function effectiveCacheTtlMs(data) {
  const partialTtl = Math.min(CACHE_TTL_MS, 2 * 60 * 1000);
  if (data?.costDetailsPending) {
    const retryMs = Math.max(1000, Number(data.retryAfterSeconds || 15) * 1000 - 1000);
    return Math.min(partialTtl, retryMs);
  }
  if (data?.costAvailable === false) return Math.min(partialTtl, 5 * 1000);
  return data?.partial || data?.stale ? partialTtl : CACHE_TTL_MS;
}

function hasUsableCostSnapshot(data, now = Date.now()) {
  if (!data || data.configured === false || data.costAvailable === false) return false;
  const isDailyRollup = data.costQuerySource === 'subscription-daily-rollup';
  if (!isDailyRollup && !['cost-details-report', 'subscription-compact-query'].includes(data.costQuerySource)) return false;
  const capturedAt = Date.parse(data.asOf || '');
  const maxAge = isDailyRollup ? MAX_STALE_DAILY_ROLLUP_AGE_MS : MAX_STALE_COST_AGE_MS;
  if (!Number.isFinite(capturedAt) || now - capturedAt < 0 || now - capturedAt > maxAge) return false;
  const hasTotal = data.totalCost != null && Number.isFinite(Number(data.totalCost));
  return hasTotal;
}

function findCachedCostSnapshot(useCases, period) {
  const candidates = new Map();
  for (const [key, entry] of cache.entries()) if (entry?.data) candidates.set(key, entry.data);
  for (const [key, data] of lastSuccessful.entries()) if (data) candidates.set(key, data);

  const configuredGroups = uniqueResourceGroups(discoverResourceGroups(useCases, parseAppMap())).map(rgKey).sort();
  const matches = [...candidates.entries()].filter(([, data]) => {
    if (!hasUsableCostSnapshot(data)) return false;
    if (data.period?.startDate !== period.startDate || data.period?.endDate !== period.endDate) return false;
    if (INCLUDE_ALL_RESOURCE_GROUPS) return data.allSubscriptionResourceGroups === true;
    const snapshotGroups = uniqueResourceGroups(data.resourceGroups || []).map(rgKey).sort();
    return data.allSubscriptionResourceGroups !== true
      && snapshotGroups.length === configuredGroups.length
      && snapshotGroups.every((group, index) => group === configuredGroups[index]);
  });
  matches.sort((a, b) => Date.parse(b[1].asOf) - Date.parse(a[1].asOf));
  return matches.length ? { key: matches[0][0], data: matches[0][1] } : null;
}

function scheduleBackgroundCostRefresh(key, useCases, options) {
  if (backgroundCostRefreshes.has(key)) return;
  backgroundCostResults.delete(key);
  const refresh = Promise.resolve()
    .then(() => getCostIntelligence(useCases, { ...options, force: true, _backgroundRefresh: true }))
    .then(result => {
      if (hasUsableCostSnapshot(result)) return;
      const warnings = Array.isArray(result?.warnings) && result.warnings.length
        ? result.warnings
        : [result?.error || result?.reason || 'Azure Cost Management did not return a valid ActualCost result.'];
      const retryAfterSeconds = Math.max(
        30,
        Number(result?.retryAfterSeconds) || (result?.throttled && throttleRemainingMs()
          ? Math.ceil(throttleRemainingMs() / 1000)
          : 60),
      );
      backgroundCostResults.set(key, {
        at: Date.now(),
        result: {
          configured: result?.configured !== false,
          costAvailable: false,
          costRefreshPending: !!result?.costDetailsPending,
          costDetailsPending: !!result?.costDetailsPending,
          period: result?.period || {
            startDate: options.startDate,
            endDate: options.endDate,
          },
          totalCost: null,
          currency: result?.currency || 'USD',
          sourceStatus: result?.sourceStatus || { cost: 'unavailable' },
          warnings,
          throttled: !!result?.throttled,
          retryAfterSeconds,
        },
      });
      console.warn('[cost] Background refresh returned no valid ActualCost:', warnings.join(' '));
    })
    .catch(err => {
      const retryAfterSeconds = Math.max(30, throttleRemainingMs() ? Math.ceil(throttleRemainingMs() / 1000) : 60);
      backgroundCostResults.set(key, {
        at: Date.now(),
        result: {
          configured: true,
          costAvailable: false,
          costRefreshPending: false,
          costDetailsPending: false,
          period: { startDate: options.startDate, endDate: options.endDate },
          totalCost: null,
          currency: 'USD',
          sourceStatus: { cost: 'unavailable' },
          warnings: [`Azure background cost refresh failed: ${err.message}`],
          retryAfterSeconds,
        },
      });
      console.warn('[cost] Background refresh failed:', err.message);
    })
    .finally(() => backgroundCostRefreshes.delete(key));
  backgroundCostRefreshes.set(key, refresh);
}

function staleCostSnapshot(data) {
  const retryAfterSeconds = data.costDetailsPending
    ? Math.max(5, Number(data.retryAfterSeconds || 15))
    : throttleRemainingMs()
      ? Math.ceil(throttleRemainingMs() / 1000)
      : 2;
  return {
    ...data,
    stale: true,
    partial: true,
    retryAfterSeconds,
    lastAttemptAt: new Date().toISOString(),
    sourceStatus: { ...(data.sourceStatus || {}), cost: 'cached', daily: 'cached', distributions: 'cached' },
    warnings: [...new Set([...(data.warnings || []), 'Azure data refresh is in progress; displaying the latest collected snapshot.'])],
  };
}

function loadPersistentCostCache() {
  try {
    const fs = require('fs');
    if (!fs.existsSync(COST_CACHE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(COST_CACHE_FILE, 'utf8'));
    for (const [key, entry] of Object.entries(parsed || {})) {
      if (entry?.data?.monthlyCostTrend?.ready) {
        rememberMonthlyCostTrend(entry.data.monthlyCostTrend, entry.data.resourceGroups, entry.data.allSubscriptionResourceGroups);
      }
      if (!entry?.data || !hasUsableCostSnapshot(entry.data)) continue;
      if (entry.data.resourceDetailsAvailable == null
          && ['cost-details-report', 'subscription-compact-query'].includes(entry.data.costQuerySource)) {
        entry.data.resourceDetailsAvailable = true;
      }
      lastSuccessful.set(key, entry.data);
      cache.set(key, { at: Number(entry.at || 0), data: entry.data });
    }
  } catch (err) {
    console.warn('[cost] Unable to read persistent cost cache:', err.message);
  }
}

function loadPersistentDailyCostCache() {
  try {
    const fs = require('fs');
    if (!fs.existsSync(COST_DAILY_CACHE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(COST_DAILY_CACHE_FILE, 'utf8'));
    for (const [scopeKey, snapshot] of Object.entries(parsed || {})) {
      const updatedAt = Date.parse(snapshot?.asOf || '');
      if (!Array.isArray(snapshot?.rows) || !snapshot?.period || !Number.isFinite(updatedAt)) continue;
      if (Date.now() - updatedAt > MAX_STALE_DAILY_ROLLUP_AGE_MS) continue;
      dailyCostRollupSnapshots.set(scopeKey, snapshot);
    }
  } catch (err) {
    console.warn('[cost] Unable to read persistent daily cost cache:', err.message);
  }
}

function persistDailyCostCache() {
  try {
    const fs = require('fs');
    const path = require('path');
    fs.mkdirSync(path.dirname(COST_DAILY_CACHE_FILE), { recursive: true });
    const entries = [...dailyCostRollupSnapshots.entries()]
      .sort((a, b) => Date.parse(b[1]?.asOf || '') - Date.parse(a[1]?.asOf || ''))
      .slice(0, 12);
    fs.writeFileSync(COST_DAILY_CACHE_FILE, JSON.stringify(Object.fromEntries(entries)));
  } catch (err) {
    console.warn('[cost] Unable to persist daily cost cache:', err.message);
  }
}

function persistSuccessfulCostCache(key, data) {
  try {
    const fs = require('fs');
    const path = require('path');
    const dir = path.dirname(COST_CACHE_FILE);
    fs.mkdirSync(dir, { recursive: true });
    let existing = {};
    try { if (fs.existsSync(COST_CACHE_FILE)) existing = JSON.parse(fs.readFileSync(COST_CACHE_FILE, 'utf8')) || {}; } catch { existing = {}; }
    existing[key] = { at: Date.now(), data };
    const entries = Object.entries(existing).sort((a,b) => Number(b[1]?.at||0) - Number(a[1]?.at||0)).slice(0, 12);
    fs.writeFileSync(COST_CACHE_FILE, JSON.stringify(Object.fromEntries(entries)));
  } catch (err) {
    console.warn('[cost] Unable to persist cost cache:', err.message);
  }
}

function loadPersistentThrottleState() {
  try {
    const fs = require('fs');
    if (!fs.existsSync(COST_THROTTLE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(COST_THROTTLE_FILE, 'utf8'));
    const until = Number(parsed?.until || 0);
    const updatedAt = Date.parse(parsed?.updatedAt || '');
    costThrottleFailureCount = Number.isFinite(updatedAt) && Date.now() - updatedAt <= COST_THROTTLE_BACKOFF_MAX_MS
      ? Math.max(0, Math.floor(Number(parsed?.failureCount) || 0))
      : 0;
    if (until > Date.now()) {
      // Preserve Azure's long Retry-After guidance across restarts without
      // allowing an invalid persisted value to hold the breaker indefinitely.
      costThrottleUntil = Math.min(until, Date.now() + Math.max(COST_THROTTLE_COOLDOWN_MS, 24 * 60 * 60 * 1000));
    }
  } catch (err) {
    console.warn('[cost] Unable to read throttle state:', err.message);
  }
}

function persistThrottleState() {
  try {
    const fs = require('fs');
    const path = require('path');
    fs.mkdirSync(path.dirname(COST_THROTTLE_FILE), { recursive: true });
    fs.writeFileSync(COST_THROTTLE_FILE, JSON.stringify({
      until: costThrottleUntil,
      failureCount: costThrottleFailureCount,
      updatedAt: new Date().toISOString(),
    }));
  } catch (err) {
    console.warn('[cost] Unable to persist throttle state:', err.message);
  }
}


function loadPersistentCostDetailsState() {
  try {
    const fs = require('fs');
    if (!fs.existsSync(COST_DETAILS_STATE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(COST_DETAILS_STATE_FILE, 'utf8')) || {};
    for (const [key, job] of Object.entries(parsed)) {
      if (!job || !job.location) continue;
      costDetailsJobs.set(key, job);
    }
  } catch (err) {
    console.warn('[cost] Unable to read Cost Details state:', err.message);
  }
}

function persistCostDetailsState() {
  try {
    const fs = require('fs');
    const path = require('path');
    fs.mkdirSync(path.dirname(COST_DETAILS_STATE_FILE), { recursive: true });
    fs.writeFileSync(COST_DETAILS_STATE_FILE, JSON.stringify(Object.fromEntries(costDetailsJobs)));
  } catch (err) {
    console.warn('[cost] Unable to persist Cost Details state:', err.message);
  }
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field.replace(/\r$/, '')); if (row.some(v => v !== '')) rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  row.push(field.replace(/\r$/, ''));
  if (row.some(v => v !== '')) rows.push(row);
  if (!rows.length) return [];
  const headers = rows.shift().map(h => String(h || '').trim());
  return rows.map(values => Object.fromEntries(headers.map((h, i) => [h, values[i] ?? ''])));
}

function firstField(obj, names) {
  for (const name of names) {
    const key = Object.keys(obj).find(k => k.toLowerCase() === name.toLowerCase());
    if (key && obj[key] !== '' && obj[key] != null) return obj[key];
  }
  return null;
}

function parseCostNumber(value) {
  const raw = String(value ?? '').replace(/,/g, '').trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function requiredCostNumber(value, source) {
  const amount = parseCostNumber(value);
  if (amount == null) throw new Error(`${source} returned a row without a valid ActualCost amount.`);
  return amount;
}

function normalizeCostDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const ymdCompact = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (ymdCompact) return `${ymdCompact[1]}-${ymdCompact[2]}-${ymdCompact[3]}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  const mdy = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (mdy) return `${mdy[3]}-${String(mdy[1]).padStart(2,'0')}-${String(mdy[2]).padStart(2,'0')}`;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? raw.slice(0, 10) : d.toISOString().slice(0, 10);
}

function normalizeCostDetailsRows(csvRows, resourceGroups, allSubscriptionResourceGroups) {
  const wanted = new Set((resourceGroups || []).map(rgKey));
  return (csvRows || []).map(r => {
    const resourceId = firstField(r, ['ResourceId', 'InstanceId', 'InstanceName']);
    const resourceGroup = firstField(r, ['ResourceGroup', 'ResourceGroupName', 'resourceGroupName']) || rgNameFromResourceId(resourceId);
    const billingCostRaw = firstField(r, ['CostInBillingCurrency', 'PreTaxCost', 'Cost', 'costInBillingCurrency']);
    const costUsdRaw = firstField(r, ['CostInUSD', 'costInUsd', 'CostUSD']);
    const currency = firstField(r, ['BillingCurrency', 'BillingCurrencyCode', 'Currency', 'billingCurrency']) || 'USD';
    const amountRaw = billingCostRaw ?? (String(currency).toUpperCase() === 'USD' ? costUsdRaw : null);
    const amount = requiredCostNumber(amountRaw, 'Azure Cost Details report');
    return {
      date: normalizeCostDate(firstField(r, ['Date', 'UsageDateTime', 'UsageDate'])),
      resourceGroup,
      resourceId: resourceId || null,
      resourceName: firstField(r, ['ResourceName', 'InstanceName']) || (resourceId ? String(resourceId).split('/').pop() : null),
      resourceType: firstField(r, ['ResourceType']) || 'Unknown',
      resourceLocation: firstField(r, ['ResourceLocation', 'Location', 'resourceLocation']) || null,
      serviceName: firstField(r, ['ServiceName', 'ConsumedService', 'MeterCategory', 'ServiceFamily']) || 'Unknown',
      serviceTier: firstField(r, ['ServiceTier']) || null,
      meter: firstField(r, ['MeterName', 'Meter']) || null,
      amount,
      costUSD: costUsdRaw != null ? parseCostNumber(costUsdRaw) : (String(currency).toUpperCase() === 'USD' ? amount : null),
      currency,
      chargeType: firstField(r, ['ChargeType']) || null,
    };
  }).filter(r => !r.resourceGroup || allSubscriptionResourceGroups || wanted.has(rgKey(r.resourceGroup)));
}

function aggregateCostDetailsRows(detailRows = []) {
  const resourceMap = new Map();
  const groupMap = new Map();
  const dailyMap = new Map();
  let totalCost = 0;
  let currency = detailRows.find(r => r.currency)?.currency || 'USD';
  for (const row of detailRows) {
    const amount = Number(row.amount || 0);
    totalCost += amount;
    currency = row.currency || currency;
    const rg = row.resourceGroup || 'Unassigned';
    const gk = rgKey(rg) || 'unassigned';
    const g = groupMap.get(gk) || { name: rg, amount: 0, currency };
    g.amount += amount; groupMap.set(gk, g);
    if (row.date) {
      const dk = `${row.date}|${gk}`;
      const d = dailyMap.get(dk) || { date: row.date, resourceGroup: rg, amount: 0, currency };
      d.amount += amount; dailyMap.set(dk, d);
    }
    if (row.resourceId) {
      const rk = `${gk}|${normalizeResourceId(row.resourceId)}|${String(row.serviceName || '')}`;
      const item = resourceMap.get(rk) || {
        resourceGroup: rg, resourceId: row.resourceId, serviceName: row.serviceName,
        resourceType: row.resourceType || 'Unknown', meter: row.meter || null, amount: 0, currency,
      };
      item.amount += amount; resourceMap.set(rk, item);
    }
  }
  return {
    costRows: [...resourceMap.values()].map(x => ({ ...x, amount: round2(x.amount) })),
    dailyRows: [...dailyMap.values()].map(x => ({ ...x, amount: round2(x.amount) })),
    groupTotals: [...groupMap.values()].map(x => ({ ...x, amount: round2(x.amount) })),
    totalCost: round2(totalCost), currency, detailRows,
    source: 'cost-details-report', warnings: [], throttled: false, costAvailable: true,
  };
}

async function downloadCostDetailsManifest(manifest, resourceGroups, allSubscriptionResourceGroups) {
  const rows = [];
  for (const blob of manifest?.blobs || []) {
    if (!blob?.blobLink) continue;
    const res = await fetch(blob.blobLink);
    if (!res.ok) throw new Error(`Cost Details blob download failed: HTTP ${res.status}`);
    const text = await res.text();
    rows.push(...parseCsv(text));
  }
  return aggregateCostDetailsRows(normalizeCostDetailsRows(rows, resourceGroups, allSubscriptionResourceGroups));
}

function costDetailsJobKey(period) { return `${period.startDate}|${period.endDate}`; }

function splitCostPeriodByMonth(period) {
  const end = new Date(`${period.endDate}T00:00:00Z`);
  const segments = [];
  let cursor = new Date(`${period.startDate}T00:00:00Z`);
  while (cursor <= end) {
    const monthEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0));
    const segmentEnd = monthEnd < end ? monthEnd : end;
    segments.push({
      startDate: cursor.toISOString().slice(0, 10),
      endDate: segmentEnd.toISOString().slice(0, 10),
    });
    cursor = new Date(segmentEnd.getTime() + 86400000);
  }
  return segments;
}

function costDetailsReportCacheKey(period, resourceGroups, allSubscriptionResourceGroups) {
  const scope = allSubscriptionResourceGroups
    ? '*'
    : (resourceGroups || []).map(rgKey).sort().join(',');
  return `${costDetailsJobKey(period)}|${scope}`;
}

function defaultMonthlyCostTrendPeriod(now = new Date()) {
  const endDate = now.toISOString().slice(0, 10);
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
  return { startDate: start.toISOString().slice(0, 10), endDate };
}

function defaultDailyCostRollupPeriod(now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 365);
  return {
    startDate: start.toISOString().slice(0, 10),
    endDate: end.toISOString().slice(0, 10),
  };
}

function isDailyCostRollupFresh(snapshot, now = Date.now()) {
  const updatedAt = Date.parse(snapshot?.asOf || '');
  const targetPeriod = defaultDailyCostRollupPeriod(new Date(now));
  return Number.isFinite(updatedAt)
    && now - updatedAt >= 0
    && now - updatedAt < COST_DAILY_ROLLUP_REFRESH_MS
    && snapshot?.period?.startDate <= targetPeriod.startDate
    && snapshot?.period?.endDate >= targetPeriod.endDate;
}

function buildMonthlyCostTrend(dailyRows, currency = 'USD', asOf = new Date().toISOString(), now = new Date()) {
  const period = defaultMonthlyCostTrendPeriod(now);
  const amountsByMonth = new Map();
  for (const row of dailyRows || []) {
    const date = normalizeCostDate(row.date);
    if (date < period.startDate || date > period.endDate) continue;
    const month = date.slice(0, 7);
    amountsByMonth.set(month, (amountsByMonth.get(month) || 0) + Number(row.amount || 0));
  }
  const rows = [];
  for (let month = new Date(`${period.startDate.slice(0, 7)}-01T00:00:00Z`),
    end = new Date(`${period.endDate.slice(0, 7)}-01T00:00:00Z`);
    month <= end;
    month = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1))) {
    const key = month.toISOString().slice(0, 7);
    rows.push({ month: key, amount: round2(amountsByMonth.get(key) || 0) });
  }
  return {
    ready: true,
    rows,
    currency,
    period,
    asOf,
  };
}

function monthlyCostTrendScopeKey(resourceGroups, allSubscriptionResourceGroups = INCLUDE_ALL_RESOURCE_GROUPS) {
  return allSubscriptionResourceGroups
    ? '*'
    : uniqueResourceGroups(resourceGroups || []).map(rgKey).sort().join(',');
}

function rememberMonthlyCostTrend(trend, resourceGroups, allSubscriptionResourceGroups = INCLUDE_ALL_RESOURCE_GROUPS) {
  if (!trend?.ready || !Array.isArray(trend.rows)) return;
  const scopeKey = trend.scopeKey || monthlyCostTrendScopeKey(resourceGroups, allSubscriptionResourceGroups);
  const existing = monthlyCostTrendSnapshots.get(scopeKey);
  if (!existing || Date.parse(trend.asOf || '') >= Date.parse(existing.asOf || '')) {
    monthlyCostTrendSnapshots.set(scopeKey, { ...trend, scopeKey });
  }
}

function getLatestMonthlyCostTrend(resourceGroups, allSubscriptionResourceGroups = INCLUDE_ALL_RESOURCE_GROUPS) {
  const scopeKey = monthlyCostTrendScopeKey(resourceGroups, allSubscriptionResourceGroups);
  let latest = monthlyCostTrendSnapshots.get(scopeKey) || null;
  const candidates = [...cache.values(), ...lastSuccessful.values()];
  for (const entry of candidates) {
    const data = entry?.data || entry;
    const trend = data?.monthlyCostTrend;
    if (!trend?.ready) continue;
    const candidateScope = trend.scopeKey
      || monthlyCostTrendScopeKey(data.resourceGroups, data.allSubscriptionResourceGroups);
    if (candidateScope !== scopeKey) continue;
    if (!latest || Date.parse(trend.asOf || data.asOf || '') > Date.parse(latest.asOf || '')) {
      latest = { ...trend, scopeKey };
    }
  }
  if (latest) monthlyCostTrendSnapshots.set(scopeKey, latest);
  return latest;
}

function withLatestMonthlyCostTrend(result) {
  if (!result || typeof result !== 'object') return result;
  const latest = getLatestMonthlyCostTrend(
    result.resourceGroups || [],
    result.allSubscriptionResourceGroups ?? INCLUDE_ALL_RESOURCE_GROUPS,
  );
  const current = result.monthlyCostTrend;
  if (!latest || (current?.ready && Date.parse(current.asOf || '') >= Date.parse(latest.asOf || ''))) return result;
  return { ...result, monthlyCostTrend: latest };
}

async function loadMonthlyCostTrend(resourceGroups, allSubscriptionResourceGroups = false) {
  const scopeKey = monthlyCostTrendScopeKey(resourceGroups, allSubscriptionResourceGroups);
  const savedRollup = dailyCostRollupSnapshots.get(scopeKey) || null;
  const savedAt = Date.parse(savedRollup?.asOf || '');
  const savedAge = Number.isFinite(savedAt) ? Date.now() - savedAt : Infinity;
  const cachedTrend = savedRollup
    ? buildMonthlyCostTrend(savedRollup.rows, savedRollup.currency || 'USD', savedRollup.asOf)
    : getLatestMonthlyCostTrend(resourceGroups, allSubscriptionResourceGroups);
  if (savedRollup && isDailyCostRollupFresh(savedRollup)) {
    cachedTrend.scopeKey = scopeKey;
    rememberMonthlyCostTrend(cachedTrend, resourceGroups, allSubscriptionResourceGroups);
    return {
      monthlyCostTrend: cachedTrend,
      dailyRows: savedRollup.rows,
      asOf: savedRollup.asOf,
      rollupPeriod: savedRollup.period,
      snapshot: savedRollup,
      refreshed: false,
      stale: false,
      available: true,
      warnings: [],
      throttled: false,
    };
  }

  if (monthlyCostTrendRequests.has(scopeKey)) return monthlyCostTrendRequests.get(scopeKey);
  const lastAttemptAt = monthlyCostTrendLastAttempts.get(scopeKey) || 0;
  if (throttleRemainingMs() > 0 || Date.now() - lastAttemptAt < COST_MONTHLY_TREND_RETRY_MS) {
    const canUseStale = savedRollup && savedAge >= 0 && savedAge <= MAX_STALE_DAILY_ROLLUP_AGE_MS;
    const warnings = canUseStale
      ? ['Showing the latest persisted daily Azure cost rollup while refresh is paused.']
      : ['Daily Azure cost rollup refresh is waiting for the Azure Cost Management cooldown to expire.'];
    const staleTrend = canUseStale ? cachedTrend : getLatestMonthlyCostTrend(resourceGroups, allSubscriptionResourceGroups);
    return {
      monthlyCostTrend: staleTrend,
      dailyRows: canUseStale ? savedRollup.rows : [],
      asOf: canUseStale ? savedRollup.asOf : staleTrend?.asOf,
      rollupPeriod: canUseStale ? savedRollup.period : null,
      snapshot: canUseStale ? savedRollup : null,
      refreshed: false,
      stale: canUseStale,
      available: !!canUseStale,
      retryAfterSeconds: throttleRemainingMs()
        ? Math.ceil(throttleRemainingMs() / 1000)
        : Math.max(1, Math.ceil((COST_MONTHLY_TREND_RETRY_MS - (Date.now() - lastAttemptAt)) / 1000)),
      warnings,
      throttled: throttleRemainingMs() > 0,
    };
  }

  monthlyCostTrendLastAttempts.set(scopeKey, Date.now());
  const request = (async () => {
    try {
      const period = defaultDailyCostRollupPeriod();
      const dailyRows = await querySubscriptionDailySnapshot(resourceGroups, period, allSubscriptionResourceGroups);
      const asOf = new Date().toISOString();
      const snapshot = { period, rows: dailyRows, currency: dailyRows[0]?.currency || 'USD', asOf };
      dailyCostRollupSnapshots.set(scopeKey, snapshot);
      persistDailyCostCache();
      const trend = buildMonthlyCostTrend(dailyRows, snapshot.currency, asOf);
      trend.scopeKey = scopeKey;
      rememberMonthlyCostTrend(trend, resourceGroups, allSubscriptionResourceGroups);
      return {
        monthlyCostTrend: trend,
        dailyRows,
        asOf,
        rollupPeriod: period,
        snapshot,
        refreshed: true,
        stale: false,
        available: true,
        warnings: [],
        throttled: false,
      };
    } catch (err) {
      const warning = `Daily Azure cost rollup refresh unavailable: ${cleanAzureError(err)}`;
      const canUseStale = savedRollup && savedAge >= 0 && savedAge <= MAX_STALE_DAILY_ROLLUP_AGE_MS;
      return {
        monthlyCostTrend: canUseStale ? cachedTrend : getLatestMonthlyCostTrend(resourceGroups, allSubscriptionResourceGroups),
        dailyRows: canUseStale ? savedRollup.rows : [],
        asOf: canUseStale ? savedRollup.asOf : cachedTrend?.asOf,
        rollupPeriod: canUseStale ? savedRollup.period : null,
        snapshot: canUseStale ? savedRollup : null,
        refreshed: false,
        stale: canUseStale,
        available: !!canUseStale,
        retryAfterSeconds: isCostThrottleError(err)
          ? Math.ceil(throttleRemainingMs() / 1000)
          : Math.ceil(COST_MONTHLY_TREND_RETRY_MS / 1000),
        warnings: [warning],
        throttled: isCostThrottleError(err),
      };
    }
  })();
  monthlyCostTrendRequests.set(scopeKey, request);
  try {
    return await request;
  } finally {
    if (monthlyCostTrendRequests.get(scopeKey) === request) monthlyCostTrendRequests.delete(scopeKey);
  }
}

function costDetailsRetryDelayMs(response) {
  const retryAfterSeconds = Number(response?.headers?.get?.('retry-after'));
  const retryMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? retryAfterSeconds * 1000
    : COST_DETAILS_POLL_MIN_MS;
  return Math.max(COST_DETAILS_POLL_MIN_MS, retryMs);
}

function scheduleCostDetailsPoll(key, job, response) {
  const retryMs = costDetailsRetryDelayMs(response);
  const nextJob = { ...job, nextPollAt: Date.now() + retryMs, updatedAt: new Date().toISOString() };
  costDetailsJobs.set(key, nextJob);
  persistCostDetailsState();
  return { pending: true, retryAfterSeconds: Math.ceil(retryMs / 1000) };
}

async function tryCostDetailsReportMonth(resourceGroups, period, allSubscriptionResourceGroups = false) {
  // Generate Cost Details is the dashboard's report source. The UI serves a
  // recent completed snapshot immediately while this operation refreshes in the background.
  // Azure accepts one calendar month per report request.
  const start = new Date(`${period.startDate}T00:00:00Z`);
  const end = new Date(`${period.endDate}T00:00:00Z`);
  const sameMonth = start.getUTCFullYear() === end.getUTCFullYear() && start.getUTCMonth() === end.getUTCMonth();
  if (!sameMonth) return { pending: false, unavailable: true, warning: 'Azure Cost Details report requests must cover one calendar month.' };

  const key = costDetailsJobKey(period);
  let job = costDetailsJobs.get(key);
  const token = await getArmToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const handleResult = async (json) => {
    if (json?.status === 'NoDataFound') return aggregateCostDetailsRows([]);
    if (json?.status === 'Failed') {
      costDetailsJobs.delete(key); persistCostDetailsState();
      throw new Error('Azure Cost Details report generation failed.');
    }
    if (json?.manifest) {
      const data = await downloadCostDetailsManifest(json.manifest, resourceGroups, allSubscriptionResourceGroups);
      costDetailsJobs.delete(key); persistCostDetailsState();
      return data;
    }
    return null;
  };

  if (job?.location) {
    if (Number(job.nextPollAt || 0) > Date.now()) {
      return { pending: true, retryAfterSeconds: Math.max(5, Math.ceil((job.nextPollAt - Date.now()) / 1000)) };
    }
    const res = await fetch(job.location, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 404 || res.status === 410) {
      costDetailsJobs.delete(key); persistCostDetailsState();
      job = null;
    } else {
      if (res.status === 202) return scheduleCostDetailsPoll(key, job, res);
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`Azure Cost Details polling failed: HTTP ${res.status} ${txt.slice(0, 240)}`);
      }
      if (res.status === 204) return scheduleCostDetailsPoll(key, job, res);
      const json = await res.json();
      const completed = await handleResult(json);
      if (completed) return completed;
      // A successful poll may still report InProgress/Queued without a manifest.
      // Keep polling the existing operation instead of creating duplicate reports.
      return scheduleCostDetailsPoll(key, job, res);
    }
  }

  const url = `https://management.azure.com${subscriptionScope()}/providers/Microsoft.CostManagement/generateCostDetailsReport?api-version=${COST_DETAILS_API_VERSION}`;
  const res = await fetch(url, {
    method: 'POST', headers,
    body: JSON.stringify({ metric: 'ActualCost', timePeriod: { start: period.startDate, end: period.endDate } }),
  });
  if (res.status === 202) {
    const location = res.headers.get('location');
    if (!location) throw new Error('Azure Cost Details accepted the report request but returned no polling location.');
    return scheduleCostDetailsPoll(key, { location, createdAt: new Date().toISOString() }, res);
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Azure Cost Details request failed: HTTP ${res.status} ${txt.slice(0, 240)}`);
  }
  const json = await res.json();
  const completed = await handleResult(json);
  return completed || { pending: true, retryAfterSeconds: 15 };
}

async function tryCostDetailsReportFallback(resourceGroups, period, allSubscriptionResourceGroups = false) {
  const detailRows = [];
  for (const segment of splitCostPeriodByMonth(period)) {
    const cacheKey = costDetailsReportCacheKey(segment, resourceGroups, allSubscriptionResourceGroups);
    const cached = costDetailsCompletedReports.get(cacheKey);
    if (cached && Date.now() - cached.at < MAX_STALE_COST_AGE_MS) {
      detailRows.push(...cached.detailRows);
      continue;
    }

    const report = await tryCostDetailsReportMonth(resourceGroups, segment, allSubscriptionResourceGroups);
    if (!report?.costAvailable) return report;
    const rows = Array.isArray(report.detailRows) ? report.detailRows : [];
    costDetailsCompletedReports.set(cacheKey, { at: Date.now(), detailRows: rows });
    detailRows.push(...rows);

    for (const [key, entry] of costDetailsCompletedReports) {
      if (Date.now() - entry.at >= MAX_STALE_COST_AGE_MS) costDetailsCompletedReports.delete(key);
    }
    while (costDetailsCompletedReports.size > 24) {
      const oldestKey = [...costDetailsCompletedReports.entries()].sort((a, b) => a[1].at - b[1].at)[0]?.[0];
      if (!oldestKey) break;
      costDetailsCompletedReports.delete(oldestKey);
    }
  }
  return aggregateCostDetailsRows(detailRows);
}

loadPersistentCostCache();
loadPersistentDailyCostCache();
loadPersistentThrottleState();
loadPersistentCostDetailsState();


function isoDateOnly(date) {
  return new Date(date).toISOString().slice(0, 10);
}

function startOfCurrentMonthUtc() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function normalizePeriod(options = {}) {
  const defaultEnd = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const currentMonthStart = startOfCurrentMonthUtc();
  const defaultStart = currentMonthStart <= defaultEnd ? currentMonthStart : `${defaultEnd.slice(0, 7)}-01`;
  const startDate = String(options.startDate || options.start || defaultStart).slice(0, 10);
  const endDate = String(options.endDate || options.end || defaultEnd).slice(0, 10);
  const start = new Date(`${startDate}T00:00:00.000Z`);
  const endInclusive = new Date(`${endDate}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(endInclusive.getTime())) throw new Error('Invalid cost date range. Use YYYY-MM-DD.');
  if (endInclusive < start) throw new Error('Cost date range end date must be on or after the start date.');
  const days = Math.floor((endInclusive - start) / 86400000) + 1;
  if (days > 366) throw new Error('Cost date range cannot exceed 366 days.');
  const endExclusive = new Date(endInclusive.getTime() + 86400000);
  return {
    startDate,
    endDate,
    from: start.toISOString(),
    to: endExclusive.toISOString(),
    days,
    label: `${startDate} to ${endDate}`,
  };
}

function customTimeframe(period) {
  return { timeframe: 'Custom', timePeriod: { from: period.from, to: period.to } };
}

function cacheKey(period, resourceGroups) {
  return `${period.startDate}|${period.endDate}|${(resourceGroups || []).map(rgKey).sort().join(',')}`;
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function fmtMoney(amount, currency) { return `${currency || 'USD'} ${round2(amount).toFixed(2)}`; }
function roundPct(n) { return Math.round((Number(n) || 0) * 10) / 10; }
function norm(v) { return String(v || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function unique(values) { return [...new Set(values.filter(Boolean).map(v => String(v).trim()).filter(Boolean))]; }

// Azure resource-group names are case-insensitive. Keep the first/canonical
// spelling we discover, but never treat casing variants as different groups.
// Cost Management and ARM occasionally differ on a trailing slash even
// though they refer to the same resource; normalize both sides before
// keying off resourceId so cost rows don't silently fail to attach to a
// resource (which otherwise renders as a real, believable-looking $0.00).
function normalizeResourceId(id) { return String(id || '').trim().replace(/\/+$/, '').toLowerCase(); }

function isSameOrDescendantResourceId(parentId, candidateId) {
  const parent = normalizeResourceId(parentId);
  const candidate = normalizeResourceId(candidateId);
  return !!parent && !!candidate && (candidate === parent || candidate.startsWith(`${parent}/`));
}

function owningOpenAiResourceId(resourceId, openAiResources = []) {
  const match = (openAiResources || []).find(r => isSameOrDescendantResourceId(r.id, resourceId));
  return match ? normalizeResourceId(match.id) : null;
}

function rgKey(value) { return String(value || '').trim().toLowerCase(); }
function uniqueResourceGroups(values) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    const name = String(value || '').trim();
    const key = rgKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}
function sameResourceGroup(a, b) { return rgKey(a) === rgKey(b); }

function parseAppMap() {
  try { return JSON.parse(process.env.AZURE_APP_RESOURCE_MAP_JSON || '{}'); }
  catch { return {}; }
}

function parseGroupList(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try { return unique(JSON.parse(raw)); } catch { /* fall through */ }
  }
  return unique(raw.split(','));
}

function parseConfiguredGroups() {
  // Cost-specific list is authoritative. The plural monitor setting is also
  // accepted as a backwards-compatible fallback because older deployments used
  // AZURE_MONITOR_RESOURCE_GROUPS for their central Azure configuration.
  return uniqueResourceGroups([
    ...parseGroupList(process.env.AZURE_COST_RESOURCE_GROUPS),
    ...parseGroupList(process.env.AZURE_MONITOR_RESOURCE_GROUPS),
  ]);
}

function discoverResourceGroups(useCases = [], appMap = {}) {
  const groups = [...parseConfiguredGroups()];
  if (LEGACY_RESOURCE_GROUP) groups.push(LEGACY_RESOURCE_GROUP);
  if (process.env.AZURE_RESOURCE_GROUP) groups.push(process.env.AZURE_RESOURCE_GROUP);
  if (process.env.AZURE_MONITOR_RESOURCE_GROUP) groups.push(process.env.AZURE_MONITOR_RESOURCE_GROUP);
  for (const app of useCases) {
    if (app.azureResourceGroup) groups.push(app.azureResourceGroup);
    for (const r of app.azureResources || []) if (r.resourceGroup) groups.push(r.resourceGroup);
  }
  for (const cfg of Object.values(appMap || {})) {
    if (!cfg || typeof cfg !== 'object') continue;
    if (cfg.resourceGroup) groups.push(cfg.resourceGroup);
    if (Array.isArray(cfg.resourceGroups)) groups.push(...cfg.resourceGroups);
    for (const r of cfg.resources || []) if (r?.resourceGroup) groups.push(r.resourceGroup);
  }
  return uniqueResourceGroups(groups);
}

function rgScope(resourceGroup) {
  return `/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${resourceGroup}`;
}

async function getArmToken() {
  if (!SUBSCRIPTION_ID) throw new Error('AZURE_SUBSCRIPTION_ID is not configured.');
  const token = await getAccessToken('https://management.azure.com/.default');
  if (!token?.token) throw new Error('Azure Managed Identity returned no ARM access token.');
  return token.token;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function retryDelayMs(res, attempt, bodyText = '') {
  const bodyHours = Number(bodyText.match(/(\d+)\s+hour/i)?.[1] || 0);
  const bodyMinutes = Number(bodyText.match(/(\d+)\s+minute/i)?.[1] || 0);
  const bodySeconds = Number(bodyText.match(/(\d+)\s+second/i)?.[1] || 0);
  const bodyDelay = (bodyHours * 3600 + bodyMinutes * 60 + bodySeconds) * 1000;
  if (bodyDelay > 0) return Math.min(bodyDelay, 24 * 60 * 60 * 1000);
  const retryAfterHeader = res?.headers?.get?.('retry-after');
  const retryAfter = Number(retryAfterHeader);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, COST_THROTTLE_BACKOFF_MAX_MS);
  const retryAfterDate = Date.parse(retryAfterHeader || '');
  if (Number.isFinite(retryAfterDate) && retryAfterDate > Date.now()) {
    return Math.min(retryAfterDate - Date.now(), COST_THROTTLE_BACKOFF_MAX_MS);
  }
  const consumptionRetry = Number(res?.headers?.get?.('x-ms-ratelimit-microsoft.consumption-retry-after'));
  if (Number.isFinite(consumptionRetry) && consumptionRetry > 0) return Math.min(consumptionRetry * 1000, COST_THROTTLE_BACKOFF_MAX_MS);
  const retryAfterMs = Number(res?.headers?.get?.('x-ms-retry-after-ms'));
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return Math.min(retryAfterMs, COST_THROTTLE_BACKOFF_MAX_MS);
  return Math.min(COST_RETRY_BASE_MS * (2 ** attempt) + Math.floor(Math.random() * 350), 15000);
}

function isCostThrottleError(err) { return Number(err?.status) === 429 || err?.code === 'COST_THROTTLED'; }
function throttleRemainingMs() { return Math.max(0, costThrottleUntil - Date.now()); }
function markCostThrottled(delayMs = COST_THROTTLE_COOLDOWN_MS) {
  // Azure Cost Management throttling is subscription/tenant-side and can last
  // much longer than one browser request. Persist the breaker across App Service
  // restarts/deployments so a restart cannot immediately hammer the API again.
  costThrottleFailureCount += 1;
  const exponentialDelay = Math.min(
    COST_THROTTLE_BACKOFF_MAX_MS,
    COST_THROTTLE_COOLDOWN_MS * (2 ** Math.min(costThrottleFailureCount - 1, 16)),
  );
  costThrottleUntil = Math.max(
    costThrottleUntil,
    Date.now() + Math.min(COST_THROTTLE_BACKOFF_MAX_MS, Math.max(5 * 60 * 1000, delayMs, exponentialDelay)),
  );
  persistThrottleState();
}
function resetCostThrottle() {
  if (!costThrottleUntil && !costThrottleFailureCount) return;
  costThrottleUntil = 0;
  costThrottleFailureCount = 0;
  persistThrottleState();
}
function cleanAzureError(err) {
  if (!err) return 'Azure request failed.';
  if (isCostThrottleError(err)) {
    const mins = Math.max(1, Math.ceil(throttleRemainingMs() / 60000));
    let detail = '';
    if (err.azureBody) {
      try {
        const body = JSON.parse(err.azureBody);
        const error = body?.error || body;
        const code = error?.code;
        const message = error?.message || body?.message;
        detail = [code, message].filter(Boolean).join(': ');
      } catch {
        detail = String(err.azureBody).replace(/\s+/g, ' ').slice(0, 240);
      }
    }
    const reason = err.code === 'COST_THROTTLED'
      ? 'the request was skipped during the server-side throttle cooldown'
      : `Azure returned HTTP 429${detail ? `: ${detail}` : ''}`;
    const requestId = err.azureRequestId ? ` Request ID: ${err.azureRequestId}.` : '';
    return `Azure Cost Management throttling: ${reason}. Retry in about ${mins} minute${mins===1?'':'s'}.${requestId}`;
  }
  try {
    const body = JSON.parse(err.azureBody || '{}');
    const msg = body?.error?.message || body?.message;
    if (msg) return `${err.status || ''} ${msg}`.trim();
  } catch { /* noop */ }
  return String(err.message || err).replace(/\s+/g, ' ').slice(0, 300);
}

async function fetchAzure(url, options = {}, label = 'Azure API') {
  const token = await getArmToken();
  let lastText = '';
  let lastStatus = 0;
  for (let attempt = 0; attempt < COST_RETRY_ATTEMPTS; attempt += 1) {
    const res = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    });
    if (res.ok) return res;
    lastStatus = res.status;
    lastText = await res.text().catch(() => '');
    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    if (res.status === 429) {
      const waitMs = retryDelayMs(res, attempt, lastText);
      const err = new Error(`${label} failed: 429 ${lastText.slice(0, 500)}`);
      err.status = 429; err.azureBody = lastText; err.retryAfterMs = waitMs;
      err.azureRequestId = res.headers.get('x-ms-request-id') || res.headers.get('x-ms-correlation-request-id');
      throw err;
    }
    if (!retryable || attempt === COST_RETRY_ATTEMPTS - 1) break;
    await sleep(retryDelayMs(res, attempt, lastText));
  }
  const err = new Error(`${label} failed: ${lastStatus} ${lastText.slice(0, 500)}`);
  err.status = lastStatus;
  err.azureBody = lastText;
  throw err;
}

async function armJson(url, options = {}) {
  const res = await fetchAzure(url, options, 'Azure API');
  return res.status === 204 ? null : res.json();
}

function isOpenAIResource(r) {
  const type = String(r.type || '').toLowerCase();
  const kind = String(r.kind || '').toLowerCase();
  return type === 'microsoft.cognitiveservices/accounts' && (kind.includes('openai') || kind === 'openai');
}

function tagsFor(r) {
  const tags = r.tags || {};
  return Object.fromEntries(Object.entries(tags).map(([k, v]) => [String(k).toLowerCase(), v]));
}

// Words that show up constantly in KPMG's internal Azure naming convention
// (go-rg-m-dev-inc-kgs-oai01, ue-kgs-*, oai-*-dev, etc.) and carry no
// signal about *which* application a resource belongs to. Stripped before
// doing fuzzy token matching so they don't produce false-positive overlaps.
const NAMING_NOISE_TOKENS = new Set([
  'go', 'rg', 'm', 'dev', 'prod', 'test', 'uat', 'stage', 'staging', 'inc',
  'kgs', 'ue', 'ue2', 'oai', 'app', 'apps', 'svc', 'service', 'openai',
  'web', 'api', 'backend', 'frontend', 'webapp', 'gpt', 'gpt4o', 'gpt4',
]);

function significantTokens(str) {
  return String(str || '')
    .split(/[^a-zA-Z0-9]+/)
    .map(t => t.toLowerCase())
    .filter(t => t.length >= 6 && !/^\d+$/.test(t) && !NAMING_NOISE_TOKENS.has(t));
}

// Purely advisory — surfaced as a hint on otherwise-Unassigned resources so an
// admin can confirm and tag them, but NEVER auto-applied to applicationId.
// A wrong auto-assignment silently mis-attributes billed cost, which is worse
// than an honest "Unassigned"; a single short substring hit (e.g. a resource
// literally named "Dataqualityfinetue" sharing the fragment "data" with
// "natural-language-data-querying") is not enough signal to act on, only to
// suggest. Requires at least two distinct token hits before suggesting.
function suggestApplicationMatch(rn, useCases) {
  const resourceTokens = significantTokens(rn);
  if (!resourceTokens.length) return null;
  let best = null;
  let bestScore = 0;
  for (const u of useCases) {
    const candidateTokens = [...new Set([...significantTokens(u.id), ...significantTokens(u.title)])];
    const score = candidateTokens.filter(t => resourceTokens.some(rt => rt === t)).length;
    if (score > bestScore) { bestScore = score; best = u; }
  }
  return bestScore >= 2 ? best.id : null;
}

function appKeyFromResource(resource, useCases) {
  const tags = tagsFor(resource);
  const tagged = tags.application || tags.app || tags.appid || tags.usecaseid || tags['application-id'] || tags['use-case-id'];
  if (tagged) {
    const match = useCases.find(u => norm(u.id) === norm(tagged) || norm(u.title) === norm(tagged));
    if (match) return match.id;
  }

  const rn = norm(resource.name);
  const explicit = useCases.find(u => (u.azureResources || []).some(x => norm(x.name) === rn));
  if (explicit) return explicit.id;

  const match = useCases.find(u => {
    const title = norm(u.title);
    const id = norm(u.id);
    let host = '';
    try { host = norm(new URL(u.launchUrl || '').hostname.split('.')[0]); } catch { /* noop */ }
    // Azure App Service hostnames commonly append a generated DNS suffix to
    // the ARM site name (for example site-abc123.eastus-01.azurewebsites.net).
    // Treat a clear name/hostname prefix relationship as the same application.
    // Require a reasonably long name to avoid short-prefix false positives.
    const hostMatchesResource = host && rn && (rn === host || (rn.length >= 8 && host.startsWith(rn)) || (host.length >= 8 && rn.startsWith(host)));
    return hostMatchesResource || (id && rn.includes(id)) || (title && title.length >= 7 && rn.includes(title));
  });
  if (match) return match.id;

  // No confident match. Do NOT auto-assign from fuzzy overlap here — see
  // suggestApplicationMatch, used separately as a non-binding hint only.
  return null;
}

function configuredResourceNames(appId, appMap) {
  const item = appMap[appId] || {};
  const names = [...(item.resourceNames || [])];
  for (const r of item.resources || []) if (r?.name) names.push(r.name);
  return new Set(names.map(norm));
}

async function listResourcesForGroup(resourceGroup) {
  let url = `https://management.azure.com${rgScope(resourceGroup)}/resources?api-version=2021-04-01`;
  const out = [];
  while (url) {
    const json = await armJson(url);
    out.push(...(json.value || []).map(r => ({ ...r, resourceGroup })));
    url = json.nextLink || null;
  }
  return out;
}

async function listSubscriptionResourceGroups() {
  let url = `https://management.azure.com/subscriptions/${SUBSCRIPTION_ID}/resourcegroups?api-version=2021-04-01`;
  const groups = [];
  while (url) {
    const json = await armJson(url);
    for (const rg of json.value || []) if (rg?.name) groups.push(rg.name);
    url = json.nextLink || null;
  }
  return uniqueResourceGroups(groups);
}

async function listSubscriptionResources() {
  let url = `https://management.azure.com/subscriptions/${SUBSCRIPTION_ID}/resources?api-version=2021-04-01`;
  const out = [];
  while (url) {
    const json = await armJson(url);
    for (const r of json.value || []) {
      const resourceGroup = rgNameFromResourceId(r.id);
      out.push({ ...r, resourceGroup });
    }
    url = json.nextLink || null;
  }
  return out;
}

async function resolveResourceGroupScope(useCases = [], appMap = {}) {
  const configured = discoverResourceGroups(useCases, appMap);
  if (!INCLUDE_ALL_RESOURCE_GROUPS) {
    return { resourceGroups: configured, allSubscriptionResourceGroups: false, discoverySource: 'configured' };
  }
  try {
    const all = await listSubscriptionResourceGroups();
    if (all.length) return { resourceGroups: all, allSubscriptionResourceGroups: true, discoverySource: 'azure-subscription' };
  } catch (err) {
    console.warn('[cost] Unable to enumerate all subscription resource groups; falling back to configured groups:', err.message);
  }
  return { resourceGroups: configured, allSubscriptionResourceGroups: false, discoverySource: 'configured-fallback' };
}

async function costQuery(scope, body) {
  if (throttleRemainingMs() > 0) {
    const err = new Error('Azure Cost Management request skipped during throttle cooldown.');
    err.status = 429; err.code = 'COST_THROTTLED';
    throw err;
  }
  const url = `https://management.azure.com${scope}/providers/Microsoft.CostManagement/query?api-version=${COST_API_VERSION}`;
  let page = await (async () => {
    try {
      const res = await fetchAzure(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, `Cost Management query for ${scope}`);
      return res.json();
    } catch (err) {
      if (Number(err?.status) === 429) markCostThrottled(err.retryAfterMs || COST_THROTTLE_COOLDOWN_MS);
      throw err;
    }
  })();
  // Cost Management paginates via properties.nextLink once a query returns
  // enough rows (common for Daily granularity across many resources/days).
  // Without following it, rows for resource groups that happen to land on
  // page 2+ silently vanish from totals and the trend chart even though the
  // query "succeeded". Merge every page's rows before returning.
  const firstPage = page;
  const rows = [...(page.properties?.rows || [])];
  let guard = 0;
  while (page.properties?.nextLink && guard < 50) {
    guard += 1;
    // Cost Management Query is a POST operation. Azure's nextLink contains the
    // skip token but still expects POST; using the fetch default (GET) returns
    // HTTP 405 and used to truncate meter/detail exports after page 1.
    let res;
    try {
      res = await fetchAzure(page.properties.nextLink, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, `Cost Management query (page ${guard + 1}) for ${scope}`);
    } catch (err) {
      if (Number(err?.status) === 429) markCostThrottled(err.retryAfterMs || COST_THROTTLE_COOLDOWN_MS);
      throw err;
    }
    page = await res.json();
    rows.push(...(page.properties?.rows || []));
  }
  resetCostThrottle();
  return { ...firstPage, properties: { ...firstPage.properties, nextLink: page.properties?.nextLink || null, rows } };
}

// Scopes a Cost Management query to just the resource groups we care about
// instead of pulling the whole subscription and filtering client-side. This
// keeps result sets small (fewer pages, far less 429 risk) and guarantees
// our resource groups can't be cut off by a row/page limit.
function resourceGroupFilter(resourceGroups) {
  if (!resourceGroups?.length) return undefined;
  return { dimensions: { name: 'ResourceGroupName', operator: 'In', values: resourceGroups } };
}

function subscriptionScope() { return `/subscriptions/${SUBSCRIPTION_ID}`; }

function rgNameFromResourceId(resourceId) {
  const match = String(resourceId || '').match(/\/resourceGroups\/([^/]+)/i);
  return match ? decodeURIComponent(match[1]) : null;
}

async function querySubscriptionCostSnapshot(resourceGroups, period, allSubscriptionResourceGroups = false) {
  // This is optional enrichment, not the source of selected-period totals.
  // Keep it to one compact row per resource/service and attempt it at most
  // once per daily-rollup refresh to avoid range-change query amplification.
  const rgFilter = allSubscriptionResourceGroups ? undefined : resourceGroupFilter(resourceGroups);
  const body = {
    type: 'ActualCost',
    ...customTimeframe(period),
    dataset: {
      granularity: 'None',
      aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
      grouping: [
        { type: 'Dimension', name: 'ResourceGroupName' },
        { type: 'Dimension', name: 'ResourceId' },
        { type: 'Dimension', name: 'ServiceName' },
      ],
      ...(rgFilter ? { filter: rgFilter } : {}),
    },
  };
  const json = await costQuery(subscriptionScope(), body);
  const { idx, rows, costIdx, currencyIdx } = parseCostRows(json);
  const wanted = new Set((resourceGroups || []).map(x => rgKey(x)));
  const resourceMap = new Map();
  const groupTotals = new Map();
  let totalCost = 0;
  let currency = 'USD';

  for (const r of rows) {
    const resourceId = r[idx('ResourceId')] || null;
    const rg = r[idx('ResourceGroupName')] || rgNameFromResourceId(resourceId);
    const amount = requiredCostNumber(r[costIdx], 'Azure Cost Management');
    currency = currencyIdx >= 0 ? (r[currencyIdx] || currency) : currency;
    if (!rg || (!allSubscriptionResourceGroups && !wanted.has(rgKey(rg)))) continue;

    // Include every billed row in subscription/RG totals, even when Azure has
    // no ResourceId (credits, taxes, marketplace and similar adjustments).
    totalCost += amount;
    const gkey = rgKey(rg);
    const currentGroup = groupTotals.get(gkey) || { name: rg, amount: 0, currency };
    currentGroup.amount += amount;
    groupTotals.set(gkey, currentGroup);

    if (!resourceId) continue;
    const rkey = `${gkey}|${normalizeResourceId(resourceId)}`;
    const item = resourceMap.get(rkey) || {
      resourceGroup: rg,
      resourceId,
      serviceName: r[idx('ServiceName')] || 'Unknown',
      resourceType: 'Unknown',
      meter: null,
      amount: 0,
      currency,
    };
    item.amount += amount;
    resourceMap.set(rkey, item);
  }

  return {
    costRows: [...resourceMap.values()].map(x => ({ ...x, amount: round2(x.amount) })),
    totalCost: round2(totalCost),
    groupTotals: [...groupTotals.values()].map(x => ({ ...x, amount: round2(x.amount) })),
    currency,
  };
}

async function querySubscriptionDailySnapshot(resourceGroups, period, allSubscriptionResourceGroups = false) {
  const rgFilter = allSubscriptionResourceGroups ? undefined : resourceGroupFilter(resourceGroups);
  const body = {
    type: 'ActualCost',
    ...customTimeframe(period),
    dataset: {
      granularity: 'Daily',
      aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
      grouping: [{ type: 'Dimension', name: 'ResourceGroupName' }],
      ...(rgFilter ? { filter: rgFilter } : {}),
    },
  };
  const json = await costQuery(subscriptionScope(), body);
  const { columns, idx, rows, costIdx, currencyIdx } = parseCostRows(json);
  const dateColumn = ['UsageDate', 'Date', 'BillingPeriodStartDate'].find(c => columns.includes(c));
  const wanted = new Set((resourceGroups || []).map(x => rgKey(x)));
  return rows.map(r => ({
    date: dateColumn ? normalizeCostDate(r[idx(dateColumn)]) : '',
    resourceGroup: r[idx('ResourceGroupName')] || 'Unassigned',
    amount: round2(requiredCostNumber(r[costIdx], 'Azure Cost Management')),
    currency: currencyIdx >= 0 ? (r[currencyIdx] || 'USD') : 'USD',
  })).filter(x => x.date && (allSubscriptionResourceGroups || wanted.has(rgKey(x.resourceGroup))));
}

async function loadCostRows(resourceGroups, period, allSubscriptionResourceGroups = false, options = {}) {
  const warnings = [];
  if (options.costReportOnly) {
    const report = await tryCostDetailsReportFallback(resourceGroups, period, allSubscriptionResourceGroups);
    if (report?.costAvailable) return { ...report, resourceDetailsAvailable: true };
    if (report?.pending) {
      return {
        costRows: [], dailyRows: [], totalCost: null, groupTotals: [],
        source: 'cost-details-pending',
        warnings: report.warning ? [report.warning] : [],
        throttled: false, costAvailable: false, costDetailsPending: true,
        retryAfterSeconds: report.retryAfterSeconds || 15,
      };
    }
    return {
      costRows: [], dailyRows: [], totalCost: null, groupTotals: [],
      source: 'cost-details-unavailable',
      warnings: report?.warning ? [report.warning] : [],
      throttled: false, costAvailable: false,
    };
  }

  const rollup = await loadMonthlyCostTrend(resourceGroups, allSubscriptionResourceGroups);
  warnings.push(...(rollup.warnings || []));
  const coverageStart = rollup.rollupPeriod?.startDate;
  const coverageEnd = rollup.rollupPeriod?.endDate;
  if (!rollup.available || !coverageStart || !coverageEnd) {
    return {
      costRows: [], dailyRows: [], totalCost: null, groupTotals: [],
      monthlyCostTrend: rollup.monthlyCostTrend || null,
      monthlyTrendAvailable: !!rollup.monthlyCostTrend?.ready,
      monthlyTrendAttempted: true,
      source: 'daily-rollup-unavailable',
      warnings,
      throttled: !!rollup.throttled,
      costAvailable: false,
      retryAfterSeconds: rollup.retryAfterSeconds || (throttleRemainingMs() ? Math.ceil(throttleRemainingMs() / 1000) : 60),
    };
  }

  if (period.endDate < coverageStart || period.startDate > coverageEnd) {
    warnings.push(`The persisted daily rollup covers ${coverageStart} through ${coverageEnd}, which does not overlap the selected period.`);
    return {
      costRows: [], dailyRows: [], totalCost: null, groupTotals: [],
      monthlyCostTrend: rollup.monthlyCostTrend || null,
      monthlyTrendAvailable: !!rollup.monthlyCostTrend?.ready,
      monthlyTrendAttempted: true,
      source: 'daily-rollup-out-of-coverage',
      warnings,
      throttled: !!rollup.throttled,
      retryAfterSeconds: rollup.retryAfterSeconds,
      costAvailable: false,
    };
  }

  const availableFrom = period.startDate < coverageStart ? coverageStart : period.startDate;
  if (period.startDate < coverageStart) {
    warnings.push(`The persisted daily rollup starts at ${coverageStart}; costs before that date are not included until refresh completes.`);
  }
  const availableThrough = period.endDate < coverageEnd ? period.endDate : coverageEnd;
  if (period.endDate > coverageEnd) {
    warnings.push(`Azure daily cost data is currently available through ${coverageEnd}; the selected period's later dates are not included yet.`);
  }
  const wantedGroups = new Set((resourceGroups || []).map(rgKey));
  const dailyRows = (rollup.dailyRows || [])
    .filter(row => row.date >= availableFrom && row.date <= availableThrough)
    .filter(row => allSubscriptionResourceGroups || wantedGroups.has(rgKey(row.resourceGroup)));
  const groupMap = new Map();
  for (const row of dailyRows) {
    const key = rgKey(row.resourceGroup);
    const group = groupMap.get(key) || { name: row.resourceGroup, amount: 0, currency: row.currency || 'USD' };
    group.amount += Number(row.amount || 0);
    groupMap.set(key, group);
  }
  const dailyTotal = round2(dailyRows.reduce((sum, row) => sum + Number(row.amount || 0), 0));
  let detailSnapshot = null;
  let detailAsOf = null;
  const rangeKey = `${period.startDate}|${period.endDate}`;
  const snapshot = rollup.snapshot;
  const cachedEnrichment = snapshot?.enrichment;
  if (cachedEnrichment?.rangeKey === rangeKey && Number.isFinite(Date.parse(cachedEnrichment.asOf || ''))
      && Date.now() - Date.parse(cachedEnrichment.asOf) < COST_DAILY_ROLLUP_REFRESH_MS) {
    detailSnapshot = cachedEnrichment.data;
    detailAsOf = cachedEnrichment.asOf;
  } else if (rollup.refreshed && snapshot && !snapshot.enrichmentAttemptedAt && !throttleRemainingMs()) {
    snapshot.enrichmentAttemptedAt = new Date().toISOString();
    snapshot.enrichmentRangeKey = rangeKey;
    persistDailyCostCache();
    try {
      detailSnapshot = await querySubscriptionCostSnapshot(resourceGroups, period, allSubscriptionResourceGroups);
      detailAsOf = new Date().toISOString();
      snapshot.enrichment = { rangeKey, asOf: detailAsOf, data: detailSnapshot };
      persistDailyCostCache();
    } catch (err) {
      warnings.push(`Optional resource/service cost enrichment unavailable; daily ActualCost totals remain available. ${cleanAzureError(err)}`);
      if (isCostThrottleError(err)) warnings.push('Detailed resource, service and region costs are deferred until the next rollup refresh.');
      persistDailyCostCache();
    }
  }

  return {
    ...(detailSnapshot || {}),
    costRows: detailSnapshot?.costRows || [],
    dailyRows,
    totalCost: detailSnapshot?.totalCost ?? dailyTotal,
    groupTotals: detailSnapshot?.groupTotals || [...groupMap.values()].map(group => ({ ...group, amount: round2(group.amount) })),
    currency: detailSnapshot?.currency || rollup.snapshot?.currency || dailyRows[0]?.currency || 'USD',
    monthlyCostTrend: rollup.monthlyCostTrend || null,
    monthlyTrendAvailable: !!rollup.monthlyCostTrend?.ready,
    monthlyTrendAttempted: true,
    source: 'subscription-daily-rollup',
    detailEnrichmentSource: detailSnapshot ? 'subscription-compact-query' : null,
    asOf: detailAsOf || rollup.asOf,
    availableFrom,
    availableThrough,
    rollupSnapshot: snapshot,
    dailyRollupRefreshed: !!rollup.refreshed,
    stale: !!rollup.stale,
    resourceDetailsAvailable: !!detailSnapshot,
    warnings,
    throttled: !!rollup.throttled || throttleRemainingMs() > 0,
    retryAfterSeconds: rollup.retryAfterSeconds,
    costAvailable: true,
  };
}

function parseCostRows(json) {
  const columns = (json.properties?.columns || []).map(c => c.name);
  const idx = name => columns.indexOf(name);
  const rows = json.properties?.rows || [];
  const costIdx = idx('PreTaxCost') >= 0 ? idx('PreTaxCost') : idx('Cost');
  if (costIdx < 0) throw new Error('Azure Cost Management response did not include a PreTaxCost or Cost column.');
  const currencyIdx = idx('Currency');
  return { columns, idx, rows, costIdx, currencyIdx };
}

async function queryCostByResource(resourceGroup, period) {
  const body = {
    type: 'ActualCost',
    ...customTimeframe(period),
    dataset: {
      granularity: 'None',
      aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
      grouping: [
        { type: 'Dimension', name: 'ResourceId' },
        { type: 'Dimension', name: 'ServiceName' },
      ],
    },
  };
  const json = await costQuery(rgScope(resourceGroup), body);
  const { idx, rows, costIdx, currencyIdx } = parseCostRows(json);
  const byResource = rows.map(r => ({
    resourceGroup,
    resourceId: r[idx('ResourceId')] || null,
    serviceName: r[idx('ServiceName')] || 'Unknown',
    resourceType: 'Unknown',
    meter: null,
    amount: round2(requiredCostNumber(r[costIdx], 'Azure Cost Management')),
    currency: r[currencyIdx] || 'USD',
  }));
  return {
    resourceGroup,
    totalCost: round2(byResource.reduce((s, x) => s + x.amount, 0)),
    currency: byResource[0]?.currency || 'USD',
    byResource,
  };
}

async function queryDailyCost(resourceGroup, period) {
  const body = {
    type: 'ActualCost',
    ...customTimeframe(period),
    dataset: {
      granularity: 'Daily',
      aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
    },
  };
  const json = await costQuery(rgScope(resourceGroup), body);
  const { columns, idx, rows, costIdx } = parseCostRows(json);
  const dateColumn = ['UsageDate', 'Date', 'BillingPeriodStartDate'].find(c => columns.includes(c));
  const currencyIdx = idx('Currency');
  return rows.map(r => ({
    date: dateColumn ? normalizeCostDate(r[idx(dateColumn)]) : '',
    resourceGroup,
    amount: round2(requiredCostNumber(r[costIdx], 'Azure Cost Management')),
    currency: currencyIdx >= 0 ? r[currencyIdx] : 'USD',
  })).filter(x => x.date);
}

async function queryBudgetForGroup(resourceGroup) {
  if (BUDGET_OVERRIDE) return null;
  if (!BUDGET_NAME) return null;
  const token = await getArmToken();
  const url = `https://management.azure.com${rgScope(resourceGroup)}/providers/Microsoft.Consumption/budgets/${encodeURIComponent(BUDGET_NAME)}?api-version=2023-05-01`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const json = await res.json();
  return Number(json.properties?.amount || 0) || null;
}

async function querySubscriptionLlmMeterCost(resourceGroups, period, allSubscriptionResourceGroups = false) {
  const body = {
    type: 'ActualCost',
    ...customTimeframe(period),
    dataset: {
      granularity: 'Daily',
      aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
      grouping: [
        { type: 'Dimension', name: 'ResourceId' },
        { type: 'Dimension', name: 'Meter' },
        { type: 'Dimension', name: 'ServiceName' },
        { type: 'Dimension', name: 'ResourceGroupName' },
      ],
      ...((!allSubscriptionResourceGroups && resourceGroupFilter(resourceGroups)) ? { filter: resourceGroupFilter(resourceGroups) } : {}),
    },
  };
  const json = await costQuery(subscriptionScope(), body);
  const { columns, idx, rows, costIdx, currencyIdx } = parseCostRows(json);
  const dateColumn = ['UsageDate', 'Date', 'BillingPeriodStartDate'].find(c => columns.includes(c));
  return rows.map(r => {
    const resourceId = r[idx('ResourceId')] || null;
    return {
      date: dateColumn ? normalizeCostDate(r[idx(dateColumn)]) : '',
      resourceId,
      resourceGroup: (idx('ResourceGroupName') >= 0 ? r[idx('ResourceGroupName')] : null) || rgNameFromResourceId(resourceId),
      meter: r[idx('Meter')] || 'Unknown',
      serviceName: r[idx('ServiceName')] || 'Unknown',
      // Keep Azure's full precision here. Rounding every meter row before
      // aggregation creates cumulative drift versus Cost Analysis. Round only
      // when presenting the final aggregate.
      amount: requiredCostNumber(r[costIdx], 'Azure Cost Management'),
      currency: currencyIdx >= 0 ? r[currencyIdx] : 'USD',
    };
  }).filter(x => x.date);
}

async function loadLlmMeterRows(resourceGroups, period, allSubscriptionResourceGroups, costLoad, options = {}) {
  if (!options.includeLlmBilling) return [];
  const snapshot = costLoad.rollupSnapshot;
  const rangeKey = `${period.startDate}|${period.endDate}`;
  const cached = snapshot?.llmEnrichment;
  if (cached?.rangeKey === rangeKey && Number.isFinite(Date.parse(cached.asOf || ''))
      && Date.now() - Date.parse(cached.asOf) < COST_DAILY_ROLLUP_REFRESH_MS) {
    return cached.rows || [];
  }
  if (!snapshot || snapshot.llmEnrichmentAttemptedAt
      || costLoad.throttled || throttleRemainingMs() > 0) return [];

  snapshot.llmEnrichmentAttemptedAt = new Date().toISOString();
  snapshot.llmEnrichmentRangeKey = rangeKey;
  persistDailyCostCache();
  const rows = await querySubscriptionLlmMeterCost(resourceGroups, period, allSubscriptionResourceGroups);
  snapshot.llmEnrichment = { rangeKey, asOf: new Date().toISOString(), rows };
  persistDailyCostCache();
  return rows;
}

function mergeMetricResponses(...responses) {
  const values = [];
  let unavailable = true;
  const errors = [];
  for (const response of responses) {
    if (!response) continue;
    if (Array.isArray(response.value)) {
      values.push(...response.value);
      unavailable = false;
    }
    if (response.unavailable && response.error) errors.push(response.error);
  }
  return { value: values, unavailable: unavailable && !values.length, error: errors.join(' | ') || null };
}

async function queryMetricSingle(resourceId, period, metricName, aggregation = 'Total', includeDeploymentDimension = true) {
  const buildUrl = (withDimension) => {
    const params = new URLSearchParams({
      // 2023-10-01 is the current Azure Monitor Metrics REST API version.
      'api-version': '2023-10-01',
      metricnames: metricName,
      timespan: `${period.from}/${period.to}`,
      interval: period.days > 62 ? 'P1D' : 'PT1H',
      aggregation,
      AutoAdjustTimegrain: 'true',
      ValidateDimensions: 'false',
    });
    if (withDimension) params.set('$filter', "ModelDeploymentName eq '*'");
    return `https://management.azure.com${resourceId}/providers/Microsoft.Insights/metrics?${params.toString()}`;
  };

  // First ask Azure for deployment-split data. Some older/variant resources
  // reject a dimension filter even though the aggregate metric is available;
  // in that case retry without the dimension instead of losing the metric.
  try {
    return await armJson(buildUrl(includeDeploymentDimension));
  } catch (err) {
    if (includeDeploymentDimension && [400, 404].includes(Number(err?.status))) {
      try { return await armJson(buildUrl(false)); }
      catch (fallbackErr) { return { unavailable: true, error: fallbackErr.message, value: [] }; }
    }
    return { unavailable: true, error: err.message, value: [] };
  }
}

async function queryMetrics(resourceId, period) {
  // Query each metric independently. Azure Monitor can reject a multi-metric
  // request when one metric is not supported by a resource/model. Independent
  // queries keep valid input/output/request metrics even when cache or a newer
  // metric name is unavailable.
  const classicNames = [
    ['ProcessedPromptTokens', 'Total'],
    ['GeneratedTokens', 'Total'],
    ['TokenTransaction', 'Total'],
    ['AzureOpenAIRequests', 'Total'],
  ];
  const classic = await Promise.all(classicNames.map(([name, agg]) => queryMetricSingle(resourceId, period, name, agg, true)));
  let merged = mergeMetricResponses(...classic);
  const names = new Set((merged.value || []).map(x => x.name?.value));

  // Foundry variants may expose newer names. Only request the missing token
  // families so we do not double count classic + modern aliases.
  const modernRequests = [];
  if (!names.has('ProcessedPromptTokens')) modernRequests.push(queryMetricSingle(resourceId, period, 'InputTokens', 'Total', true));
  if (!names.has('GeneratedTokens')) modernRequests.push(queryMetricSingle(resourceId, period, 'OutputTokens', 'Total', true));
  if (!names.has('TokenTransaction')) modernRequests.push(queryMetricSingle(resourceId, period, 'TotalTokens', 'Total', true));
  if (modernRequests.length) merged = mergeMetricResponses(merged, ...(await Promise.all(modernRequests)));

  // Cache-match is a percentage, so Average is the correct aggregation. It is
  // optional (not all PAYG deployments expose it), and failure must not make
  // the token/request metrics unavailable.
  const cache = await queryMetricSingle(resourceId, period, 'AzureOpenAIContextTokensCacheMatchRate', 'Average', true);
  const withCache = mergeMetricResponses(merged, cache);
  // Treat the resource as unavailable only when none of the core metrics were
  // returned. An unsupported cache metric is informational, not fatal.
  const coreValues = (merged.value || []);
  return {
    value: [...coreValues, ...((cache.value || []))],
    unavailable: coreValues.length === 0,
    error: coreValues.length === 0 ? (merged.error || cache.error || null) : null,
    optionalWarnings: cache.unavailable && cache.error ? [cache.error] : [],
  };
}

function metricNameValue(metric) {
  return metric?.name?.value || metric?.name?.localizedValue || '';
}

function metricPointValue(point, preferAverage = false) {
  if (preferAverage && typeof point?.average === 'number') return point.average;
  if (typeof point?.total === 'number') return point.total;
  if (typeof point?.average === 'number') return point.average;
  if (typeof point?.count === 'number') return point.count;
  return 0;
}

function deploymentKey(dims = {}) {
  return [dims.ModelDeploymentName || dims.modeldeploymentname || 'All deployments', dims.ModelName || dims.modelname || '—', dims.ModelVersion || dims.modelversion || '—'].join('|');
}

function aggregateDeploymentMetrics(json) {
  const deployments = new Map();
  const daily = new Map();
  const cacheSamples = [];
  const getDeployment = dims => {
    const key = deploymentKey(dims);
    if (!deployments.has(key)) deployments.set(key, {
      deploymentName: dims.ModelDeploymentName || dims.modeldeploymentname || 'All deployments',
      modelName: dims.ModelName || dims.modelname || '—',
      modelVersion: dims.ModelVersion || dims.modelversion || '—',
      region: dims.Region || dims.region || null,
      inputTokens: 0, outputTokens: 0, totalTokens: 0, requests: 0,
      cacheMatchWeighted: 0, cacheMatchSamples: 0,
    });
    return deployments.get(key);
  };

  for (const metric of json?.value || []) {
    const name = metricNameValue(metric);
    const isCache = name === 'AzureOpenAIContextTokensCacheMatchRate';
    const isInput = name === 'ProcessedPromptTokens' || name === 'InputTokens';
    const isOutput = name === 'GeneratedTokens' || name === 'OutputTokens';
    const isTotal = name === 'TokenTransaction' || name === 'TotalTokens';
    const isRequests = name === 'AzureOpenAIRequests';
    if (!isCache && !isInput && !isOutput && !isTotal && !isRequests) continue;

    for (const ts of metric.timeseries || []) {
      const dims = Object.fromEntries((ts.metadatavalues || []).map(d => [d.name?.value, d.value]));
      const deployment = getDeployment(dims);
      for (const point of ts.data || []) {
        const stamp = point.timeStamp || point.timestamp;
        const day = stamp ? String(stamp).slice(0, 10) : null;
        const value = metricPointValue(point, isCache);
        if (isInput) deployment.inputTokens += value;
        if (isOutput) deployment.outputTokens += value;
        if (isTotal) deployment.totalTokens += value;
        if (isRequests) deployment.requests += value;
        if (isCache && typeof value === 'number') {
          deployment.cacheMatchWeighted += value;
          deployment.cacheMatchSamples += 1;
          cacheSamples.push(value);
        }
        if (day) {
          const row = daily.get(day) || { date: day, inputTokens: 0, outputTokens: 0, totalTokens: 0, requests: 0, cacheMatchWeighted: 0, cacheMatchSamples: 0 };
          if (isInput) row.inputTokens += value;
          if (isOutput) row.outputTokens += value;
          if (isTotal) row.totalTokens += value;
          if (isRequests) row.requests += value;
          if (isCache) { row.cacheMatchWeighted += value; row.cacheMatchSamples += 1; }
          daily.set(day, row);
        }
      }
    }
  }

  const deploymentRows = [...deployments.values()].map(row => ({
    ...row,
    inputTokens: Math.round(row.inputTokens),
    outputTokens: Math.round(row.outputTokens),
    totalTokens: Math.round(row.totalTokens || row.inputTokens + row.outputTokens),
    requests: Math.round(row.requests),
    cacheMatchRatePct: row.cacheMatchSamples ? roundPct(row.cacheMatchWeighted / row.cacheMatchSamples) : null,
  }));
  const dailyRows = [...daily.values()].map(row => ({
    date: row.date,
    inputTokens: Math.round(row.inputTokens),
    outputTokens: Math.round(row.outputTokens),
    totalTokens: Math.round(row.totalTokens || row.inputTokens + row.outputTokens),
    requests: Math.round(row.requests),
    cacheMatchRatePct: row.cacheMatchSamples ? roundPct(row.cacheMatchWeighted / row.cacheMatchSamples) : null,
  })).sort((a, b) => a.date.localeCompare(b.date));
  return {
    deployments: deploymentRows,
    daily: dailyRows,
    cacheMatchRatePct: cacheSamples.length ? roundPct(cacheSamples.reduce((s, x) => s + x, 0) / cacheSamples.length) : null,
  };
}

function metricTotal(json, metricName) {
  const metric = (json?.value || []).find(m => m.name?.value === metricName || m.name?.localizedValue === metricName);
  if (!metric) return { total: 0, series: [] };
  let total = 0;
  const series = [];
  for (const ts of metric.timeseries || []) {
    const dims = Object.fromEntries((ts.metadatavalues || []).map(d => [d.name?.value, d.value]));
    let seriesTotal = 0;
    let weighted = 0;
    let weight = 0;
    for (const p of ts.data || []) {
      if (typeof p.total === 'number') seriesTotal += p.total;
      if (typeof p.average === 'number') { weighted += p.average; weight += 1; }
    }
    const avg = weight ? weighted / weight : 0;
    total += seriesTotal;
    series.push({ ...dims, total: seriesTotal, average: avg });
  }
  return { total, series };
}

function llmMeterCategory(meter) {
  const m = String(meter || '').toLowerCase();
  if (/cached|cache/.test(m)) return 'cache';
  if (/outp|output|completion/.test(m)) return 'output';
  if (/inp|input|prompt/.test(m)) return 'input';
  return 'other';
}

function modelFromMeter(meter) {
  let text = String(meter || '').trim();
  if (!text) return 'Other';
  text = text
    .replace(/\b(cached\s+)?(inp|input|prompt|outp|output|completion)\b.*$/i, '')
    .replace(/\b(tokens?|global|glbl|regional|std|standard)\b/ig, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text || 'Other';
}

function isLlmBillingRow(row) {
  const service = String(row?.serviceName || '').toLowerCase();
  const meter = String(row?.meter || '').toLowerCase();
  const type = String(row?.resourceType || '').toLowerCase();
  // Azure has used both Azure OpenAI and Foundry Models naming in Cost
  // Management. Meter names are the most stable billing signal, so accept
  // token/model meters even when ResourceId is blank or does not exactly
  // match the ARM Cognitive Services resource.
  const openAiService = /openai|foundry models|cognitive services|ai services/.test(service) || /cognitiveservices|openai/.test(type);
  const tokenMeter = /(gpt|o1|o3|o4|model|tokens?|inp|outp|input|output|cached|prompt|completion)/.test(meter);
  return (openAiService && tokenMeter) || (/\b(gpt|o1|o3|o4)[- _0-9a-z.]*\b/.test(meter) && /token|inp|outp|input|output|cached/.test(meter));
}

function mergeTokenDaily(resourceSeries) {
  const map = new Map();
  for (const rows of resourceSeries || []) {
    for (const row of rows || []) {
      const cur = map.get(row.date) || { date: row.date, inputTokens: 0, outputTokens: 0, totalTokens: 0, requests: 0, cacheWeighted: 0, cacheSamples: 0 };
      cur.inputTokens += Number(row.inputTokens || 0);
      cur.outputTokens += Number(row.outputTokens || 0);
      cur.totalTokens += Number(row.totalTokens || 0);
      cur.requests += Number(row.requests || 0);
      if (row.cacheMatchRatePct != null) { cur.cacheWeighted += Number(row.cacheMatchRatePct); cur.cacheSamples += 1; }
      map.set(row.date, cur);
    }
  }
  return [...map.values()].map(x => ({
    date: x.date,
    inputTokens: Math.round(x.inputTokens),
    outputTokens: Math.round(x.outputTokens),
    totalTokens: Math.round(x.totalTokens || x.inputTokens + x.outputTokens),
    requests: Math.round(x.requests),
    cacheMatchRatePct: x.cacheSamples ? roundPct(x.cacheWeighted / x.cacheSamples) : null,
  })).sort((a, b) => a.date.localeCompare(b.date));
}

function costSourceAvailable(costLoad) {
  return !!costLoad && costLoad.costAvailable === true;
}

function unavailableCostView(base = {}, period, resourceGroups, scope, warning) {
  const resources = Array.isArray(base.resources)
    ? base.resources.map(r => ({ ...r, cost: null }))
    : [];
  const serviceCount = new Set(resources.map(r => r.serviceName || r.type).filter(Boolean)).size;
  return {
    ...base,
    configured: true,
    costAvailable: false,
    period: base.period || { startDate: period.startDate, endDate: period.endDate, days: period.days, label: period.label },
    resourceGroups: base.resourceGroups || resourceGroups,
    resourceGroupCount: base.resourceGroupCount ?? resourceGroups.length,
    allSubscriptionResourceGroups: base.allSubscriptionResourceGroups ?? scope.allSubscriptionResourceGroups,
    resourceGroupDiscoverySource: base.resourceGroupDiscoverySource || scope.discoverySource,
    totalCost: null,
    resourceAttributedCost: null,
    budget: null,
    consumedPct: null,
    status: 'neutral',
    dailyCost: [],
    byService: [],
    byRegion: [],
    byResourceGroup: (base.byResourceGroup?.length ? base.byResourceGroup : resourceGroups.map(name => ({ name, resourceCount: resources.filter(r => sameResourceGroup(r.resourceGroup, name)).length })))
      .map(x => ({ ...x, amount: null, pct: null, aiCost: null })),
    resources,
    serviceCount,
    resourceCostDetails: [],
    applications: Array.isArray(base.applications) ? base.applications.map(a => ({ ...a, totalCost: null, aiCost: null })) : [],
    openAiUsage: Array.isArray(base.openAiUsage) ? base.openAiUsage.map(u => ({ ...u, cost: null, inputCost: null, outputCost: null, cacheCost: null, otherCost: null })) : [],
    llm: {
      ...(base.llm || {}),
      totalCost: null,
      costBreakdown: { input: null, output: null, cache: null, other: null },
      costByModel: [],
      dailyCost: [],
    },
    partial: true,
    stale: false,
    throttled: true,
    retryAfterSeconds: throttleRemainingMs() ? Math.ceil(throttleRemainingMs() / 1000) : 0,
    lastAttemptAt: new Date().toISOString(),
    warnings: [...new Set([warning, ...(base.warnings || []).filter(w => !/throttl|429|deferred/i.test(String(w)))].filter(Boolean))],
  };
}

function mergeDailyTrend(rows) {
  const map = new Map();
  for (const row of rows.flat()) {
    const key = String(row.date);
    const current = map.get(key) || { date: key, amount: 0, groups: {} };
    current.amount += Number(row.amount || 0);
    current.groups[row.resourceGroup] = round2((current.groups[row.resourceGroup] || 0) + Number(row.amount || 0));
    map.set(key, current);
  }
  return [...map.values()].map(x => ({ ...x, amount: round2(x.amount) })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

function cachePrimaryCostSnapshot(key, period, resourceGroups, allSubscriptionResourceGroups, costLoad) {
  const costTotal = round2(costLoad.totalCost ?? (costLoad.costRows || []).reduce((sum, row) => sum + Number(row.amount || 0), 0));
  const currency = costLoad.currency || 'USD';
  const dailyRows = mergeDailyTrend([costLoad.dailyRows || []]);
  const dailyByDate = new Map(dailyRows.map(row => [normalizeCostDate(row.date), row]));
  const dailyCost = [];
  if (costLoad.costAvailable) {
    const coverageStart = costLoad.availableFrom || period.startDate;
    const coverageEnd = costLoad.availableThrough || period.endDate;
    for (let cursor = new Date(`${coverageStart}T00:00:00Z`), end = new Date(`${coverageEnd}T00:00:00Z`); cursor <= end; cursor = new Date(cursor.getTime() + 86400000)) {
      const date = cursor.toISOString().slice(0, 10);
      dailyCost.push(dailyByDate.get(date) || { date, amount: 0, currency });
    }
  }
  const asOf = costLoad.asOf || new Date().toISOString();
  const monthlyCostTrend = costLoad.monthlyCostTrend?.ready
    ? costLoad.monthlyCostTrend
    : costLoad.monthlyTrendAvailable
      ? buildMonthlyCostTrend(dailyRows, currency, asOf)
      : null;
  const byResourceGroup = (costLoad.groupTotals || []).map(group => ({
    name: group.name,
    amount: round2(group.amount),
    pct: costTotal ? roundPct(Number(group.amount || 0) / costTotal * 100) : 0,
  }));
  const snapshot = {
    configured: true,
    period: { startDate: period.startDate, endDate: period.endDate, days: period.days, label: period.label },
    resourceGroups,
    resourceGroupCount: resourceGroups.length,
    allSubscriptionResourceGroups,
    costAvailable: true,
    totalCost: costTotal,
    resourceAttributedCost: null,
    currency,
    budget: null,
    consumedPct: null,
    status: 'neutral',
    resourceCount: 0,
    openAiResourceCount: 0,
    byResourceGroup,
    byService: [],
    byRegion: [],
    dailyCost,
    serviceCount: 0,
    resources: [],
    resourceCostDetails: [],
    applications: [],
    openAiUsage: [],
    llm: {
      totalCost: null,
      costBreakdown: { input: null, output: null, cache: null, other: null },
      costByModel: [],
      dailyCost: [],
      tokenDaily: [],
      deployments: [],
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
      totalRequests: 0,
      cacheMatchRatePct: null,
    },
    asOf,
    monthlyCostTrend,
    monthlyTrendAttempted: true,
    partial: true,
    stale: !!costLoad.stale,
    costRefreshPending: true,
    throttled: !!costLoad.throttled,
    retryAfterSeconds: costLoad.retryAfterSeconds || (throttleRemainingMs() ? Math.ceil(throttleRemainingMs() / 1000) : 15),
    costQuerySource: costLoad.source,
    resourceDetailsAvailable: !!costLoad.resourceDetailsAvailable,
    sourceStatus: {
      cost: costLoad.stale ? 'cached' : 'live',
      daily: monthlyCostTrend ? (costLoad.stale ? 'cached' : 'live') : 'deferred',
      distributions: costLoad.resourceDetailsAvailable ? 'pending' : 'deferred',
      llmBilling: 'pending',
      llmTelemetry: 'pending',
    },
    warnings: [...new Set([
      ...(costLoad.warnings || []),
      ...(costLoad.resourceDetailsAvailable ? ['Azure ActualCost is available; resource inventory and supporting cost breakdowns are still loading.'] : []),
    ])],
  };
  cache.set(key, { at: Date.now(), data: snapshot });
  lastSuccessful.set(key, snapshot);
  persistSuccessfulCostCache(key, snapshot);
  return snapshot;
}

async function getCostIntelligence(useCases = [], options = {}) {
  if (!SUBSCRIPTION_ID) return { configured: false, reason: 'AZURE_SUBSCRIPTION_ID is not configured.' };

  const period = normalizePeriod(options);
  if (options.backgroundCostRefreshOnly && !options._backgroundRefresh) {
    const saved = findCachedCostSnapshot(useCases, period);
    const refreshKey = `background-query:${period.startDate}|${period.endDate}`;
    const failedRefresh = backgroundCostResults.get(refreshKey);
    const failedRetryMs = failedRefresh
      ? Math.max(0, Number(failedRefresh.result.retryAfterSeconds || 60) * 1000 - (Date.now() - failedRefresh.at))
      : 0;
    const throttleMs = throttleRemainingMs();
    if (throttleMs > 0 && !backgroundCostRefreshes.has(refreshKey) && !failedRefresh?.result.costDetailsPending) {
      const retryAfterSeconds = Math.ceil(throttleMs / 1000);
      const cooldownWarning = 'Azure Cost Management requests are paused during the subscription-wide throttle cooldown.';
      if (saved) {
        return {
          ...staleCostSnapshot(saved.data),
          costRefreshPending: false,
          throttled: true,
          retryAfterSeconds,
          warnings: [...new Set([...(saved.data.warnings || []), cooldownWarning])],
        };
      }
      return {
        configured: true,
        period: { startDate: period.startDate, endDate: period.endDate, days: period.days, label: period.label },
        costAvailable: false,
        costRefreshPending: false,
        costDetailsPending: false,
        throttled: true,
        retryAfterSeconds,
        totalCost: null,
        currency: 'USD',
        sourceStatus: { cost: 'unavailable', daily: 'unavailable', distributions: 'unavailable' },
        warnings: [...new Set([...(failedRefresh?.result.warnings || []), cooldownWarning])],
      };
    }
    if (saved) {
      const ageMs = Date.now() - Date.parse(saved.data.asOf);
      const refreshInFlight = backgroundCostRefreshes.has(refreshKey);
      if (failedRefresh && failedRetryMs > 0 && !refreshInFlight) {
        return {
          ...staleCostSnapshot(saved.data),
          costRefreshPending: false,
          retryAfterSeconds: Math.ceil(failedRetryMs / 1000),
          warnings: [...new Set([...(saved.data.warnings || []), ...failedRefresh.result.warnings])],
        };
      }
      const dailyScopeKey = monthlyCostTrendScopeKey(
        saved.data.resourceGroups || [],
        saved.data.allSubscriptionResourceGroups ?? INCLUDE_ALL_RESOURCE_GROUPS,
      );
      const dailyRollupFresh = isDailyCostRollupFresh(dailyCostRollupSnapshots.get(dailyScopeKey));
      const refreshAge = saved.data.costQuerySource === 'subscription-daily-rollup'
        ? !dailyRollupFresh
        : ageMs >= COST_BACKGROUND_REFRESH_AFTER_MS;
      const refreshDue = options.force
        || refreshAge
        || (saved.data.costRefreshPending && !refreshInFlight)
        || !saved.data.monthlyTrendAttempted;
      if (!refreshDue) {
        return {
          ...saved.data,
          stale: false,
          partial: !!saved.data.partial,
          costRefreshPending: !!saved.data.costRefreshPending,
        };
      }

      const snapshot = staleCostSnapshot(saved.data);
      snapshot.retryAfterSeconds = 15;
      snapshot.costRefreshPending = true;
      snapshot.costDetailsPending = false;
      cache.set(saved.key, { at: Date.now(), data: snapshot });
      scheduleBackgroundCostRefresh(refreshKey, useCases, {
        startDate: period.startDate,
        endDate: period.endDate,
      });
      return snapshot;
    }

    if (failedRefresh && failedRetryMs > 0 && !backgroundCostRefreshes.has(refreshKey)) {
      return { ...failedRefresh.result, retryAfterSeconds: Math.ceil(failedRetryMs / 1000) };
    }

    scheduleBackgroundCostRefresh(refreshKey, useCases, {
      startDate: period.startDate,
      endDate: period.endDate,
    });
    return {
      configured: true,
      costAvailable: false,
      costRefreshPending: true,
      retryAfterSeconds: 5,
      period: { startDate: period.startDate, endDate: period.endDate, days: period.days, label: period.label },
      totalCost: null,
      currency: 'USD',
      sourceStatus: { cost: 'pending', daily: 'pending', distributions: 'pending' },
      warnings: ['No recent cost snapshot is available. Azure is refreshing cost data in the background.'],
    };
  }

  if (options.costReportOnly && !options._backgroundRefresh) {
    const saved = findCachedCostSnapshot(useCases, period);
    if (saved) {
      const ageMs = Date.now() - Date.parse(saved.data.asOf);
      const refreshDue = options.force || saved.data.costDetailsPending || ageMs >= COST_BACKGROUND_REFRESH_AFTER_MS;
      if (!refreshDue) return { ...saved.data, stale: false, partial: false };

      const snapshot = staleCostSnapshot(saved.data);
      if (!saved.data.costDetailsPending) snapshot.retryAfterSeconds = 2;
      cache.set(saved.key, { at: Date.now(), data: snapshot });
      scheduleBackgroundCostRefresh(saved.key, useCases, options);
      return snapshot;
    }
  }

  const appMap = parseAppMap();
  const scope = await resolveResourceGroupScope(useCases, appMap);
  const resourceGroups = scope.resourceGroups;
  const allSubscriptionResourceGroups = scope.allSubscriptionResourceGroups;
  if (!resourceGroups.length) {
    return {
      configured: false,
      reason: 'No Azure resource groups are configured. Set AZURE_COST_RESOURCE_GROUPS or map azureResourceGroup on the registered applications.',
    };
  }

  const key = cacheKey(period, resourceGroups);
  const cached = cache.get(key);
  const effectiveCacheTtl = effectiveCacheTtlMs(cached?.data);
  if (!options._backgroundRefresh && hasUsableCostSnapshot(cached?.data)) {
    const snapshotAgeMs = Date.now() - Date.parse(cached.data.asOf);
    if (!options.force && !cached.data.stale && snapshotAgeMs < 15 * 1000) return cached.data;
    const snapshot = staleCostSnapshot(cached.data);
    cache.set(key, { at: Date.now(), data: snapshot });
    scheduleBackgroundCostRefresh(key, useCases, options);
    return snapshot;
  }
  if (!options._backgroundRefresh && cached?.data && !cached.data.stale && Date.now() - cached.at < effectiveCacheTtl) return cached.data;

  try {
    const warnings = [];
    const costLoad = await loadCostRows(resourceGroups, period, allSubscriptionResourceGroups, options);
    costLoad.warnings = Array.isArray(costLoad.warnings) ? costLoad.warnings : [];
    const costAvailable = costSourceAvailable(costLoad);
    costLoad.monthlyTrendAvailable = !!costLoad.monthlyCostTrend?.ready;
    costLoad.monthlyTrendAttempted = true;
    warnings.push(...costLoad.warnings);
    if (options._backgroundRefresh && costAvailable) {
      cachePrimaryCostSnapshot(key, period, resourceGroups, allSubscriptionResourceGroups, costLoad);
    }

    if (options._backgroundRefresh && !costAvailable) {
      const retryAfterSeconds = Number(costLoad.retryAfterSeconds)
        || (throttleRemainingMs() ? Math.ceil(throttleRemainingMs() / 1000) : 60);
      return {
        configured: true,
        period: { startDate: period.startDate, endDate: period.endDate, days: period.days, label: period.label },
        resourceGroups,
        resourceGroupCount: resourceGroups.length,
        allSubscriptionResourceGroups,
        costAvailable: false,
        costRefreshPending: !!costLoad.costDetailsPending,
        costDetailsPending: !!costLoad.costDetailsPending,
        totalCost: null,
        currency: costLoad.currency || 'USD',
        costQuerySource: costLoad.source,
        throttled: !!costLoad.throttled,
        retryAfterSeconds,
        sourceStatus: {
          cost: costLoad.costDetailsPending ? 'pending' : 'unavailable',
          daily: 'unavailable',
          distributions: 'unavailable',
          llmBilling: 'unavailable',
          llmTelemetry: 'unavailable',
        },
        warnings: [...new Set([...warnings, 'Azure did not return valid cost data for this period.'])],
        asOf: new Date().toISOString(),
      };
    }

    // In all-subscription mode use ONE ARM resource-list request instead of one
    // request per RG. This scales to dozens/hundreds of RGs and avoids ARM bursts.
    const resourceInventoryPromise = allSubscriptionResourceGroups
      ? listSubscriptionResources()
      : Promise.allSettled(resourceGroups.map(rg => listResourcesForGroup(rg)));
    const resourceInventoryResult = await resourceInventoryPromise;

    // Meter-level cost is a second Cost Management query. Never issue it while
    // Cost Management is throttled; doing so only extends the 429 window.
    let llmMeterRows = [];
    try {
      llmMeterRows = await loadLlmMeterRows(resourceGroups, period, allSubscriptionResourceGroups, costLoad, options);
    } catch (err) {
      if (isCostThrottleError(err)) warnings.push(cleanAzureError(err));
      else warnings.push(`LLM billed-cost detail unavailable: ${cleanAzureError(err)}`);
    }

    const resourcesByGroup = new Map(resourceGroups.map(rg => [rg, []]));
    if (allSubscriptionResourceGroups) {
      for (const resource of resourceInventoryResult || []) {
        const rg = resource.resourceGroup;
        if (!rg) continue;
        const canonical = resourceGroups.find(x => sameResourceGroup(x, rg)) || rg;
        if (!resourcesByGroup.has(canonical)) resourcesByGroup.set(canonical, []);
        resourcesByGroup.get(canonical).push(resource);
      }
    } else {
      resourceInventoryResult.forEach((result, i) => {
        const rg = resourceGroups[i];
        if (result.status === 'fulfilled') resourcesByGroup.set(rg, result.value);
        else { resourcesByGroup.set(rg, []); warnings.push(`Resource inventory unavailable for ${rg}: ${result.reason?.message || result.reason}`); }
      });
    }

    const latestAvailableDate = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const isCurrentMonth = period.startDate === startOfCurrentMonthUtc() && period.endDate === latestAvailableDate;
    const budgets = new Map();
    if (isCurrentMonth && BUDGET_NAME && !BUDGET_OVERRIDE && !allSubscriptionResourceGroups) {
      for (const rg of resourceGroups) {
        try { budgets.set(rg, await queryBudgetForGroup(rg)); }
        catch (err) { warnings.push(`Budget unavailable for ${rg}: ${err.message}`); }
      }
    }

    const allCostRows = costLoad.costRows;
    const currency = costLoad.currency || allCostRows[0]?.currency || costLoad.dailyRows[0]?.currency || llmMeterRows[0]?.currency || 'USD';
    const dailyCostRaw = mergeDailyTrend([costLoad.dailyRows]);
    // Render one point for every selected calendar day. Azure can omit a day
    // when there is no returned charge; keeping the date axis complete avoids
    // a misleading jump from Sep 1 straight to a later returned date.
    const dailyByDate = new Map(dailyCostRaw.map(x => [normalizeCostDate(x.date), x]));
    const dailyCost = [];
    if (costAvailable) {
      const coverageStart = costLoad.availableFrom || period.startDate;
      const coverageEnd = costLoad.availableThrough || period.endDate;
      for (let cursor = new Date(`${coverageStart}T00:00:00Z`), end = new Date(`${coverageEnd}T00:00:00Z`); cursor <= end; cursor = new Date(cursor.getTime() + 86400000)) {
        const date = cursor.toISOString().slice(0, 10);
        dailyCost.push(dailyByDate.get(date) || { date, amount: 0, currency: costLoad.currency || 'USD' });
      }
    }
    // The persistent daily rollup is the reliable total when optional
    // resource-level enrichment is unavailable.
    const totalCost = costAvailable
      ? round2(costLoad.totalCost ?? allCostRows.reduce((s, x) => s + Number(x.amount || 0), 0))
      : 0;
    const groupTotalsByKey = new Map((costLoad.groupTotals || []).map(x => [rgKey(x.name), Number(x.amount || 0)]));

    const groupPayloads = resourceGroups.map(resourceGroup => {
      const byResource = allCostRows.filter(x => sameResourceGroup(x.resourceGroup, resourceGroup));
      const daily = costLoad.dailyRows.filter(x => sameResourceGroup(x.resourceGroup, resourceGroup));
      return {
        resourceGroup,
        resources: resourcesByGroup.get(resourceGroup) || [],
        costs: {
          resourceGroup,
          totalCost: costAvailable ? round2(groupTotalsByKey.get(rgKey(resourceGroup)) ?? byResource.reduce((s, x) => s + Number(x.amount || 0), 0)) : 0,
          currency: byResource[0]?.currency || currency,
          byResource,
        },
        daily,
        budget: budgets.get(resourceGroup) || null,
      };
    });

    const budget = isCurrentMonth ? (BUDGET_OVERRIDE || (() => {
      const vals = groupPayloads.map(x => x.budget).filter(v => Number(v) > 0);
      return vals.length ? round2(vals.reduce((s, v) => s + Number(v), 0)) : null;
    })()) : null;

    const costById = new Map();
    for (const c of allCostRows) {
      if (!c.resourceId) continue;
      const idKey = normalizeResourceId(c.resourceId);
      const existing = costById.get(idKey) || {
        resourceId: c.resourceId, resourceGroup: c.resourceGroup, amount: 0,
        currency: c.currency, serviceName: c.serviceName, resourceType: c.resourceType, meters: [],
      };
      existing.amount += Number(c.amount || 0);
      existing.meters.push({ meter: c.meter, amount: c.amount });
      costById.set(idKey, existing);
    }

    const resourcesRaw = groupPayloads.flatMap(x => x.resources);
    const inventory = resourcesRaw.map(r => {
      const c = costById.get(normalizeResourceId(r.id));
      const applicationId = appKeyFromResource(r, useCases);
      return {
        id: r.id, name: r.name, type: r.type, kind: r.kind || null,
        resourceGroup: r.resourceGroup, location: r.location || null, tags: r.tags || {},
        sku: r.sku?.name || r.sku?.tier || null,
        cost: costLoad.resourceDetailsAvailable ? round2(c?.amount || 0) : null, currency: c?.currency || currency,
        serviceName: c?.serviceName || r.type?.split('/').pop() || 'Unknown',
        meters: c?.meters || [], applicationId,
        suggestedApplicationId: applicationId ? null : suggestApplicationMatch(r.name, useCases),
      };
    });

    for (const c of allCostRows) {
      if (!c.resourceId || inventory.some(r => normalizeResourceId(r.id) === normalizeResourceId(c.resourceId))) continue;
      inventory.push({
        id: c.resourceId, name: c.resourceId.split('/').pop(), type: c.resourceType, kind: null,
        resourceGroup: c.resourceGroup, location: null, tags: {}, sku: null,
        cost: c.amount, currency: c.currency, serviceName: c.serviceName,
        meters: [{ meter: c.meter, amount: c.amount }], applicationId: null,
      });
    }

    const inventoryById = new Map(inventory.map(r => [normalizeResourceId(r.id), r]));
    // Keep billed detail rows when available; the compact cost query is the
    // reliable resource-level fallback when Azure throttles the detail query.
    const resourceDetailRows = llmMeterRows.length ? llmMeterRows : allCostRows;
    const resourceCostDetails = resourceDetailRows.map(row => {
      const resource = inventoryById.get(normalizeResourceId(row.resourceId));
      return {
        usageDate: row.date,
        resourceId: row.resourceId,
        resourceName: resource?.name || String(row.resourceId || '').split('/').pop(),
        resourceType: resource?.type || 'Unknown',
        resourceLocation: resource?.location || null,
        resourceGroupName: row.resourceGroup || resource?.resourceGroup || null,
        serviceName: resource?.serviceName || 'Unknown',
        serviceTier: resource?.sku || null,
        meter: row.meter,
        costUSD: row.currency === 'USD' ? Number(row.amount || 0) : null,
        cost: Number(row.amount || 0),
        currency: row.currency || currency,
      };
    });

    // Keep the full meter dataset for resource reconciliation/export, but use
    // only Azure OpenAI / Foundry token billing rows for the LLM dashboard.
    // Do not require ResourceId to match ARM: Cost Management frequently emits
    // Foundry billing rows with a parent/alternate/blank resource identifier.
    const llmBilledRows = llmMeterRows.filter(isLlmBillingRow);

    const openAiResources = inventory.filter(isOpenAIResource);
    const openAiIds = new Set(openAiResources.map(r => normalizeResourceId(r.id)));
    const openAiUsage = [];
    const deploymentRows = [];
    const tokenSeries = [];

    for (const r of openAiResources) {
      const metrics = await queryMetrics(r.id, period);
      if (metrics.unavailable && metrics.error) {
        const statusHint = /403|authorization|forbidden/i.test(metrics.error)
          ? ' Verify Monitoring Reader is assigned to the genaiplaygtest2 managed identity at the Azure OpenAI resource/RG scope.'
          : '';
        warnings.push(`Azure OpenAI metrics unavailable for ${r.name}: ${metrics.error}.${statusHint}`);
      }
      const aggregate = aggregateDeploymentMetrics(metrics);
      tokenSeries.push(aggregate.daily);
      let appId = r.applicationId;
      const directMap = Object.entries(appMap).find(([, cfg]) => (cfg.resourceNames || []).some(n => norm(n) === norm(r.name)) || (cfg.resources || []).some(x => norm(x?.name) === norm(r.name)));
      if (directMap) appId = directMap[0];

      const meterRows = llmBilledRows.filter(m => isSameOrDescendantResourceId(r.id, m.resourceId));
      const split = { input: 0, output: 0, cache: 0, other: 0 };
      for (const row of meterRows) split[llmMeterCategory(row.meter)] += Number(row.amount || 0);
      Object.keys(split).forEach(k => { split[k] = round2(split[k]); });
      const actualCost = costAvailable ? round2(meterRows.reduce((s, row) => s + Number(row.amount || 0), 0) || r.cost) : null;

      const inputTokens = aggregate.deployments.reduce((s, d) => s + Number(d.inputTokens || 0), 0);
      const outputTokens = aggregate.deployments.reduce((s, d) => s + Number(d.outputTokens || 0), 0);
      const totalTokens = aggregate.deployments.reduce((s, d) => s + Number(d.totalTokens || 0), 0) || inputTokens + outputTokens;
      const requests = aggregate.deployments.reduce((s, d) => s + Number(d.requests || 0), 0);

      openAiUsage.push({
        resourceId: r.id, resourceName: r.name, resourceGroup: r.resourceGroup,
        applicationId: appId || null,
        applicationName: useCases.find(u => u.id === appId)?.title || 'Unassigned',
        cost: actualCost,
        inputCost: split.input, outputCost: split.output, cacheCost: split.cache, otherCost: split.other,
        requests: Math.round(requests), inputTokens: Math.round(inputTokens), outputTokens: Math.round(outputTokens),
        totalTokens: Math.round(totalTokens), cacheMatchRatePct: aggregate.cacheMatchRatePct,
        metricsUnavailable: !!metrics.unavailable, metricsError: metrics.unavailable ? metrics.error : null,
        costPending: (inputTokens > 0 || outputTokens > 0 || requests > 0) && !meterRows.length && !r.cost,
      });

      for (const dep of aggregate.deployments) {
        deploymentRows.push({
          resourceId: r.id, resourceName: r.name, resourceGroup: r.resourceGroup,
          applicationId: appId || null,
          applicationName: useCases.find(u => u.id === appId)?.title || 'Unassigned',
          ...dep,
        });
      }
    }

    const tokenDaily = mergeTokenDaily(tokenSeries);
    const llmDailyMap = new Map();
    const llmCostByModelMap = new Map();
    const llmCostBreakdown = { input: 0, output: 0, cache: 0, other: 0 };
    for (const row of llmBilledRows) {
      const category = llmMeterCategory(row.meter);
      llmCostBreakdown[category] += Number(row.amount || 0);
      const daily = llmDailyMap.get(row.date) || { date: row.date, inputCost: 0, outputCost: 0, cacheCost: 0, otherCost: 0, totalCost: 0 };
      daily[`${category}Cost`] += Number(row.amount || 0);
      daily.totalCost += Number(row.amount || 0);
      llmDailyMap.set(row.date, daily);
      const model = modelFromMeter(row.meter);
      llmCostByModelMap.set(model, (llmCostByModelMap.get(model) || 0) + Number(row.amount || 0));
    }
    Object.keys(llmCostBreakdown).forEach(k => { llmCostBreakdown[k] = round2(llmCostBreakdown[k]); });
    const llmDailyCost = [...llmDailyMap.values()].map(x => ({
      ...x,
      inputCost: round2(x.inputCost), outputCost: round2(x.outputCost), cacheCost: round2(x.cacheCost),
      otherCost: round2(x.otherCost), totalCost: round2(x.totalCost),
    })).sort((a, b) => a.date.localeCompare(b.date));
    const llmCostByModel = [...llmCostByModelMap.entries()].map(([name, amount]) => ({ name, amount: round2(amount) })).sort((a, b) => b.amount - a.amount);

    // Normalized billed LLM detail. This is intentionally sourced from Azure
    // ActualCost rather than a hard-coded token price. Application ownership is
    // inherited from the owning Azure OpenAI resource where a safe mapping is
    // available; otherwise the row remains Unassigned instead of guessing.
    // Build a conservative application-attribution index. Billing rows do not
    // always carry the same ResourceId as ARM/Monitor. We therefore use, in
    // order: exact/parent OpenAI resource, explicit resource mapping/tags, a
    // unique OpenAI resource in the billing RG, then a unique monitored
    // Playground application in that RG. We never pick arbitrarily when an RG
    // contains multiple candidate applications.
    const appIdsByRg = new Map();
    for (const inv of inventory) {
      const appId = inv.applicationId || appKeyFromResource(inv, useCases);
      if (!appId || !inv.resourceGroup) continue;
      const key = norm(inv.resourceGroup);
      if (!appIdsByRg.has(key)) appIdsByRg.set(key, new Set());
      appIdsByRg.get(key).add(appId);
    }
    function attributedApplication(row, resource) {
      let appId = resource?.applicationId || (resource ? appKeyFromResource(resource, useCases) : null);
      if (appId) return { appId, method: 'azure-resource' };
      const synthetic = { id: row.resourceId, name: String(row.resourceId||'').split('/').pop(), resourceGroup: row.resourceGroup, tags: {} };
      appId = appKeyFromResource(synthetic, useCases);
      if (appId) return { appId, method: 'billing-resource' };
      if (row.resourceGroup) {
        const candidates = [...(appIdsByRg.get(norm(row.resourceGroup)) || [])];
        if (candidates.length === 1) return { appId: candidates[0], method: 'unique-resource-group' };
      }
      return { appId: null, method: 'unassigned' };
    }

    const llmCostDetails = llmBilledRows.map(row => {
      const ownerId = owningOpenAiResourceId(row.resourceId, openAiResources);
      let resource = openAiResources.find(r => normalizeResourceId(r.id) === normalizeResourceId(ownerId || row.resourceId));
      if (!resource && row.resourceGroup) {
        const sameRg = openAiResources.filter(r => sameResourceGroup(r.resourceGroup, row.resourceGroup));
        if (sameRg.length === 1) resource = sameRg[0];
      }
      const attribution = attributedApplication(row, resource);
      const applicationId = attribution.appId;
      return {
        usageDate: row.date,
        resourceId: row.resourceId || null,
        resourceName: resource?.name || (row.resourceId ? String(row.resourceId).split('/').pop() : 'Azure OpenAI / Foundry'),
        resourceGroupName: row.resourceGroup || resource?.resourceGroup || null,
        serviceName: row.serviceName || 'Foundry Models',
        applicationId,
        applicationName: useCases.find(u => u.id === applicationId)?.title || 'Unassigned',
        attributionMethod: attribution.method,
        model: modelFromMeter(row.meter),
        tokenType: llmMeterCategory(row.meter),
        meter: row.meter,
        cost: Number(row.amount || 0),
        currency: row.currency || currency,
      };
    }).sort((a,b)=>String(a.usageDate).localeCompare(String(b.usageDate)) || String(a.applicationName).localeCompare(String(b.applicationName)) || String(a.model).localeCompare(String(b.model)));
    const totalLlmCost = round2(Object.values(llmCostBreakdown).reduce((s, v) => s + Number(v || 0), 0) || openAiUsage.reduce((s, u) => s + Number(u.cost || 0), 0));
    const llmBillingStatus = llmMeterRows.length ? 'live' : options.includeLlmBilling ? 'unavailable' : 'on-demand';

    const applicationRows = useCases.map(app => {
      const resourceNames = configuredResourceNames(app.id, appMap);
      const appResources = inventory.filter(r => {
        if (r.applicationId === app.id) return true;
        if (resourceNames.size && resourceNames.has(norm(r.name))) return true;
        if ((app.azureResources || []).some(x => norm(x.name) === norm(r.name))) return true;
        try { const host = new URL(app.launchUrl || '').hostname.split('.')[0]; return host && norm(r.name) === norm(host); }
        catch { return false; }
      });
      const usage = openAiUsage.filter(x => x.applicationId === app.id || resourceNames.has(norm(x.resourceName)));
      return {
        id: app.id, name: app.title, owner: app.owner, ownerEmail: app.ownerEmail,
        resourceGroups: uniqueResourceGroups(appResources.map(r => r.resourceGroup)), resourceCount: appResources.length,
        totalCost: costAvailable && costLoad.resourceDetailsAvailable ? round2(appResources.reduce((s, r) => s + Number(r.cost || 0), 0)) : null,
        aiCost: costAvailable ? round2(usage.reduce((s, u) => s + Number(u.cost || 0), 0)) : null,
        inputTokens: usage.reduce((s, u) => s + u.inputTokens, 0), outputTokens: usage.reduce((s, u) => s + u.outputTokens, 0),
        totalTokens: usage.reduce((s, u) => s + u.totalTokens, 0), requests: usage.reduce((s, u) => s + u.requests, 0),
      };
    });

    const serviceMap = new Map();
    // Build service distribution from the same detailed ActualCost rows used by
    // the KPI/export so the donut always reconciles to Actual Azure Cost.
    for (const row of resourceCostDetails) {
      const name = row.serviceName || 'Unknown / unattributed';
      serviceMap.set(name, (serviceMap.get(name) || 0) + Number(row.cost || 0));
    }
    const byService = costLoad.resourceDetailsAvailable
      ? [...serviceMap.entries()].map(([name, amount]) => ({ name, amount: round2(amount), pct: totalCost ? roundPct(amount / totalCost * 100) : 0 })).sort((a, b) => b.amount - a.amount)
      : [];

    const byResourceGroup = groupPayloads.map(x => {
      const rgResources = inventory.filter(r => sameResourceGroup(r.resourceGroup, x.resourceGroup));
      const rgAi = openAiUsage.filter(u => sameResourceGroup(u.resourceGroup, x.resourceGroup));
      return {
        name: x.resourceGroup, amount: round2(x.costs.totalCost), pct: totalCost ? roundPct(x.costs.totalCost / totalCost * 100) : 0,
        resourceCount: rgResources.length, aiCost: round2(rgAi.reduce((s, u) => s + u.cost, 0)),
        totalTokens: rgAi.reduce((s, u) => s + u.totalTokens, 0), budget: x.budget,
      };
    }).sort((a, b) => b.amount - a.amount);

    const regionMap = new Map();
    for (const row of resourceCostDetails) {
      const name = row.resourceLocation || 'Unknown / unattributed';
      regionMap.set(name, (regionMap.get(name) || 0) + Number(row.cost || 0));
    }
    const byRegion = costLoad.resourceDetailsAvailable
      ? [...regionMap.entries()].map(([name, amount]) => ({ name, amount: round2(amount), pct: totalCost ? roundPct(amount / totalCost * 100) : 0 })).sort((a, b) => b.amount - a.amount)
      : [];

    const consumedPct = budget ? roundPct(totalCost / budget * 100) : null;
    const status = consumedPct == null ? 'neutral' : consumedPct > 100 ? 'critical' : consumedPct >= 80 ? 'attention' : consumedPct >= 60 ? 'monitor' : 'normal';
    const resourceAttributedCost = !costLoad.resourceDetailsAvailable ? null : resourceCostDetails.length
      ? round2(resourceCostDetails.reduce((s, r) => s + Number(r.cost || 0), 0))
      : round2(inventory.reduce((s, r) => s + Number(r.cost || 0), 0));
    if (costAvailable && resourceAttributedCost != null && Math.abs(resourceAttributedCost - totalCost) > Math.max(1, Math.abs(totalCost) * 0.02)) {
      warnings.push(`Azure actual cost (${fmtMoney(totalCost, currency)}) differs from resource-attributed cost (${fmtMoney(resourceAttributedCost, currency)}). The difference can be credits, refunds, taxes, marketplace or other charges without a ResourceId.`);
    }

    const hasFreshActualCost = costAvailable && totalCost != null;
    const currentCoreComplete = hasFreshActualCost && costLoad.resourceDetailsAvailable && byService.length > 0 && byRegion.length > 0;
    const asOf = costLoad.asOf || new Date().toISOString();
    const result = {
      configured: true,
      period: { startDate: period.startDate, endDate: period.endDate, days: period.days, label: period.label },
      resourceGroup: resourceGroups.length === 1 ? resourceGroups[0] : null,
      resourceGroups, resourceGroupCount: resourceGroups.length,
      allSubscriptionResourceGroups, resourceGroupDiscoverySource: scope.discoverySource,
      costAvailable,
      totalCost: costAvailable ? totalCost : null, resourceAttributedCost: costAvailable ? resourceAttributedCost : null, currency,
      budget: costAvailable ? budget : null, consumedPct: costAvailable ? consumedPct : null, status,
      resourceCount: inventory.length, openAiResourceCount: openAiResources.length,
      byResourceGroup: costAvailable ? byResourceGroup : byResourceGroup.map(x => ({ ...x, amount: null, pct: null, aiCost: null })),
      byService: costAvailable ? byService : [], byRegion: costAvailable ? byRegion : [], dailyCost: costAvailable ? dailyCost : [],
      monthlyCostTrend: costLoad.monthlyCostTrend?.ready
        ? costLoad.monthlyCostTrend
        : costLoad.monthlyTrendAvailable ? buildMonthlyCostTrend(dailyCostRaw, currency, asOf) : null,
      monthlyTrendAttempted: true,
      serviceCount: new Set(inventory.map(r => r.serviceName || r.type).filter(Boolean)).size,
      resources: inventory.map(r => ({ ...r, cost: costAvailable && costLoad.resourceDetailsAvailable ? r.cost : null })).sort((a, b) => Number(b.cost || 0) - Number(a.cost || 0)),
      resourceCostDetails: costAvailable && costLoad.resourceDetailsAvailable ? resourceCostDetails : [],
      applications: applicationRows.sort((a, b) => b.totalCost - a.totalCost),
      openAiUsage,
      llm: {
        totalCost: costAvailable ? totalLlmCost : null,
        costBreakdown: costAvailable ? llmCostBreakdown : { input: null, output: null, cache: null, other: null },
        costByModel: costAvailable ? llmCostByModel : [],
        dailyCost: costAvailable ? llmDailyCost : [],
        costDetails: costAvailable ? llmCostDetails : [],
        tokenDaily,
        deployments: deploymentRows.sort((a, b) => b.totalTokens - a.totalTokens),
        totalInputTokens: openAiUsage.reduce((s, u) => s + Number(u.inputTokens || 0), 0),
        totalOutputTokens: openAiUsage.reduce((s, u) => s + Number(u.outputTokens || 0), 0),
        totalTokens: openAiUsage.reduce((s, u) => s + Number(u.totalTokens || 0), 0),
        totalRequests: openAiUsage.reduce((s, u) => s + Number(u.requests || 0), 0),
        cacheMatchRatePct: (() => { const vals = openAiUsage.map(u => u.cacheMatchRatePct).filter(v => v != null); return vals.length ? roundPct(vals.reduce((s, v) => s + Number(v), 0) / vals.length) : null; })(),
      },
      asOf,
      partial: !currentCoreComplete && !(costAvailable && !costLoad.resourceDetailsAvailable),
      stale: !!costLoad.stale,
      sourceStatus: {
        cost: costAvailable ? (costLoad.stale ? 'cached' : 'live') : 'unavailable',
        daily: costLoad.monthlyTrendAvailable ? (costLoad.stale ? 'cached' : 'live') : (costAvailable ? 'deferred' : 'unavailable'),
        distributions: costLoad.resourceDetailsAvailable ? 'live' : (costAvailable ? 'deferred' : 'unavailable'),
        llmBilling: costAvailable ? llmBillingStatus : 'deferred',
        llmTelemetry: tokenDaily.length || deploymentRows.length ? 'live' : 'unavailable',
      },
      costQuerySource: costLoad.source,
      resourceDetailsAvailable: !!costLoad.resourceDetailsAvailable,
      warnings: [...new Set([
        ...warnings,
        ...(costAvailable && !costLoad.resourceDetailsAvailable
          ? ['Resource, service and region cost breakdowns are deferred; selected-period and resource-group totals come from the daily Azure ActualCost rollup.']
          : []),
      ])],
      throttled: !!costLoad.throttled || throttleRemainingMs() > 0,
      retryAfterSeconds: costLoad.retryAfterSeconds || (throttleRemainingMs() ? Math.ceil(throttleRemainingMs() / 1000) : 0),
      costDetailsPending: !!costLoad.costDetailsPending,
      cacheTtlMinutes: Math.round(CACHE_TTL_MS / 60000),
      notes: [
        'Selected-period totals and resource-group costs use a persistent daily Azure Cost Management ActualCost rollup; detailed resource/service/region costs are optional enrichment.',
        allSubscriptionResourceGroups ? 'Resource groups and resources are auto-discovered subscription-wide; AZURE_COST_RESOURCE_GROUPS is not required for coverage.' : 'Resource-group coverage is limited to configured/discovered application RGs.',
        'Azure OpenAI input/output/request metrics are read from Azure Monitor and split by ModelDeploymentName when the metric exposes that dimension.',
        'LLM input/output/cache cost is classified from the Cost Management Meter field; token telemetry is not used to estimate billed cost.',
        'No end-user identity or user-level token data is collected or displayed.',
      ],
    };
    // Keep the last validated cost snapshot when Azure returns no fresh ActualCost
    // total. A new total is used immediately even if supporting charts are deferred.
    const storedPriorComplete = lastSuccessful.get(key);
    const priorSnapshot = hasUsableCostSnapshot(storedPriorComplete) ? storedPriorComplete : null;
    if (!hasFreshActualCost && priorSnapshot) {
      const stable = {
        ...priorSnapshot,
        llm: { ...priorSnapshot.llm, tokenDaily: result.llm?.tokenDaily || priorSnapshot.llm?.tokenDaily || [], deployments: result.llm?.deployments || priorSnapshot.llm?.deployments || [], totalInputTokens: result.llm?.totalInputTokens ?? priorSnapshot.llm?.totalInputTokens, totalOutputTokens: result.llm?.totalOutputTokens ?? priorSnapshot.llm?.totalOutputTokens, totalTokens: result.llm?.totalTokens ?? priorSnapshot.llm?.totalTokens, totalRequests: result.llm?.totalRequests ?? priorSnapshot.llm?.totalRequests, cacheMatchRatePct: result.llm?.cacheMatchRatePct ?? priorSnapshot.llm?.cacheMatchRatePct },
        stale: true,
        partial: false,
        throttled: !!costLoad.throttled || throttleRemainingMs() > 0,
        retryAfterSeconds: costLoad.retryAfterSeconds || (throttleRemainingMs() ? Math.ceil(throttleRemainingMs()/1000) : 0),
        costDetailsPending: !!costLoad.costDetailsPending,
        lastAttemptAt: new Date().toISOString(),
        sourceStatus: { ...(priorSnapshot.sourceStatus || {}), cost: 'cached', daily: 'cached', distributions: 'cached', llmTelemetry: (result.llm?.tokenDaily?.length || result.llm?.deployments?.length) ? 'live' : (priorSnapshot.sourceStatus?.llmTelemetry || 'unavailable') },
        warnings: [...new Set(warnings)],
      };
      cache.set(key, { at: Date.now(), data: stable });
      return stable;
    }

    cache.set(key, { at: Date.now(), data: result });
    const completeCoreSnapshot = hasFreshActualCost;
    if (completeCoreSnapshot) {
      lastSuccessful.set(key, result);
      persistSuccessfulCostCache(key, result);
    }
    return result;
  } catch (err) {
    const storedPrior = lastSuccessful.get(key);
    const prior = hasUsableCostSnapshot(storedPrior) ? storedPrior : null;
    if (prior) {
      const staleResult = {
        ...prior, stale: true, partial: true, lastAttemptAt: new Date().toISOString(),
        warnings: [...new Set([...(prior.warnings || []), `Latest Azure refresh failed: ${cleanAzureError(err)}`])],
      };
      cache.set(key, { at: Date.now(), data: staleResult });
      return staleResult;
    }
    const partial = {
      configured: true, costAvailable: false, partial: true, stale: false,
      period: { startDate: period.startDate, endDate: period.endDate, days: period.days, label: period.label },
      resourceGroups, resourceGroupCount: resourceGroups.length,
      allSubscriptionResourceGroups, resourceGroupDiscoverySource: scope.discoverySource,
      totalCost: null, resourceAttributedCost: null, currency: 'USD', budget: null, consumedPct: null, status: 'neutral',
      resourceCount: 0, openAiResourceCount: 0, byResourceGroup: [], byService: [], byRegion: [], dailyCost: [],
      resources: [], resourceCostDetails: [], applications: [], openAiUsage: [],
      llm: { totalCost: null, costBreakdown: { input: null, output: null, cache: null, other: null }, costByModel: [], dailyCost: [], tokenDaily: [], deployments: [], totalInputTokens: 0, totalOutputTokens: 0, totalTokens: 0, totalRequests: 0, cacheMatchRatePct: null },
      asOf: new Date().toISOString(), lastAttemptAt: new Date().toISOString(),
      warnings: [`Azure data is temporarily unavailable: ${cleanAzureError(err)}`],
      notes: ['The dashboard remains visible and will populate on the next successful Azure refresh.'],
    };
    cache.set(key, { at: Date.now(), data: partial });
    return partial;
  }
}

async function getCostSummary(options = {}) { return getCostIntelligence([], options); }
function clearCache() { cache.clear(); }

module.exports = { getCostSummary, getCostIntelligence, withLatestMonthlyCostTrend, clearCache };

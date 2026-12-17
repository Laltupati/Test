'use strict';
/**
 * Cost warehouse: a persistent, month-partitioned store of Azure daily cost rows.
 *
 * Why it exists
 * -------------
 * The Usage & Cost dashboard used to call Azure Cost Management whenever the user
 * picked a new date range. Cost Management is throttled per subscription/tenant, so
 * every new range risked an HTTP 429 and a long cooldown, which blanked the dashboard
 * during demos.
 *
 * Now the server collects the last 6 months once (and tops up in the background on a
 * schedule), keeps the rows on disk, and answers ANY date range by aggregating local
 * rows. The browser never waits on Azure, so range changes cannot be throttled.
 *
 * Layout: { version, syncedAt, months: { 'YYYY-MM': { fetchedAt, source, rows: [...] } } }
 * Persisted as gzip JSON so six months of meter-level rows stay small on /home/data.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const VERSION = 1;
const FILE = process.env.AZURE_COST_WAREHOUSE_FILE || '/home/data/genai-playground-cost-warehouse.json.gz';

const store = { version: VERSION, syncedAt: null, months: {} };

function load() {
  try {
    const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(FILE)).toString('utf8'));
    if (parsed?.version === VERSION && parsed.months && typeof parsed.months === 'object') {
      store.syncedAt = parsed.syncedAt || null;
      store.months = parsed.months;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[cost-warehouse] restore failed:', err.message);
  }
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(store)));
    fs.renameSync(tmp, FILE);
    return true;
  } catch (err) {
    console.error('[cost-warehouse] persist failed:', err.message);
    return false;
  }
}

const monthOf = date => String(date).slice(0, 7);

/** Calendar months (YYYY-MM) touched by an inclusive YYYY-MM-DD range. */
function monthsInRange(startDate, endDate) {
  const out = [];
  let y = Number(startDate.slice(0, 4)), m = Number(startDate.slice(5, 7));
  const endKey = endDate.slice(0, 7);
  for (let guard = 0; guard < 24; guard += 1) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    out.push(key);
    if (key >= endKey) break;
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

function monthBounds(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { startDate: `${month}-01`, endDate: `${month}-${String(last).padStart(2, '0')}` };
}

/** Collapse raw rows so a month stays compact: one row per day/resource/service/meter/charge type. */
function compact(rows) {
  const map = new Map();
  for (const r of rows || []) {
    if (!r?.date || !Number.isFinite(Number(r.amount))) continue;
    const k = [r.date, String(r.resourceGroup || '').toLowerCase(), String(r.resourceId || '').toLowerCase(),
      r.serviceName || '', r.meter || '', r.chargeType || '', r.currency || 'USD'].join('|');
    const hit = map.get(k);
    if (hit) { hit.amount += Number(r.amount); if (hit.costUSD != null && r.costUSD != null) hit.costUSD += Number(r.costUSD); continue; }
    map.set(k, {
      date: r.date, resourceGroup: r.resourceGroup || null, resourceId: r.resourceId || null,
      resourceName: r.resourceName || null, resourceType: r.resourceType || 'Unknown',
      resourceLocation: r.resourceLocation || null, serviceName: r.serviceName || 'Unknown',
      serviceTier: r.serviceTier || null, meter: r.meter || null, amount: Number(r.amount),
      costUSD: r.costUSD != null ? Number(r.costUSD) : null, currency: r.currency || 'USD',
      chargeType: r.chargeType || null,
    });
  }
  return [...map.values()];
}

function putMonth(month, rows, source) {
  store.months[month] = { fetchedAt: new Date().toISOString(), source: source || 'unknown', rows: compact(rows) };
  return persist();
}

function markSynced() {
  store.syncedAt = new Date().toISOString();
  return persist();
}

function hasMonth(month) { return Array.isArray(store.months[month]?.rows); }
function monthAgeMs(month, now = Date.now()) {
  const at = Date.parse(store.months[month]?.fetchedAt || '');
  return Number.isFinite(at) ? Math.max(0, now - at) : Infinity;
}

/** What is missing for a period? Empty array means the whole period is available locally. */
function missingMonths(period) {
  return monthsInRange(period.startDate, period.endDate).filter(m => !hasMonth(m));
}

/**
 * Detail rows for a period, optionally scoped to resource groups.
 * Returns null when any month in the period has never been collected.
 */
function query(period, { allResourceGroups = true, resourceGroups = [] } = {}) {
  const months = monthsInRange(period.startDate, period.endDate);
  if (months.some(m => !hasMonth(m))) return null;
  const wanted = new Set((resourceGroups || []).map(g => String(g).toLowerCase()));
  const rows = [];
  for (const m of months) {
    for (const r of store.months[m].rows) {
      if (r.date < period.startDate || r.date > period.endDate) continue;
      if (!allResourceGroups && r.resourceGroup && !wanted.has(String(r.resourceGroup).toLowerCase())) continue;
      rows.push(r);
    }
  }
  const stamps = months.map(m => Date.parse(store.months[m].fetchedAt)).filter(Number.isFinite);
  return {
    detailRows: rows,
    // Freshness shown to the user = when the warehouse last completed a successful sync,
    // falling back to the newest month stamp. Per-month ages are exposed separately.
    asOf: store.syncedAt || (stamps.length ? new Date(Math.max(...stamps)).toISOString() : null),
    oldestMonthFetchedAt: stamps.length ? new Date(Math.min(...stamps)).toISOString() : null,
    months,
  };
}

/** Daily totals (all resource groups) across the whole warehouse, for the monthly trend chart. */
function dailyTotals(allResourceGroups = true, resourceGroups = []) {
  const wanted = new Set((resourceGroups || []).map(g => String(g).toLowerCase()));
  const map = new Map();
  for (const entry of Object.values(store.months)) {
    for (const r of entry.rows || []) {
      if (!allResourceGroups && r.resourceGroup && !wanted.has(String(r.resourceGroup).toLowerCase())) continue;
      map.set(r.date, (map.get(r.date) || 0) + Number(r.amount || 0));
    }
  }
  return [...map.entries()].map(([date, amount]) => ({ date, amount }));
}

function status(windowMonths = []) {
  const ready = windowMonths.filter(hasMonth);
  return {
    monthsReady: ready.length, monthsTotal: windowMonths.length, syncedAt: store.syncedAt,
    months: Object.fromEntries(windowMonths.map(m => [m, hasMonth(m) ? store.months[m].fetchedAt : null])),
  };
}

function prune(keepMonths) {
  const keep = new Set(keepMonths);
  let changed = false;
  for (const m of Object.keys(store.months)) if (!keep.has(m)) { delete store.months[m]; changed = true; }
  if (changed) persist();
}

/** Test helper: reset in-memory state without touching disk. */
function _reset() { store.syncedAt = null; store.months = {}; }

load();

module.exports = {
  monthsInRange, monthBounds, putMonth, markSynced, hasMonth, monthAgeMs, missingMonths,
  query, dailyTotals, status, prune, compact, _reset, FILE,
};

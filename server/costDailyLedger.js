'use strict';
const fs = require('node:fs');
const path = require('node:path');
const FILE = process.env.AZURE_COST_DAILY_LEDGER_FILE || '/home/data/genai-playground-daily-cost-ledger.json';
const days = new Map();
try {
  const content = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  for (const [key, value] of Object.entries(content)) days.set(key, value);
} catch (e) { if (e.code !== 'ENOENT') console.warn('[cost-ledger] load failed:', e.message); }
function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(days)));
    fs.renameSync(tmp, FILE);
  } catch (e) { console.warn('[cost-ledger] persist failed:', e.message); }
}
function dateList(start, end) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '') || start > end) return [];
  const dates = [];
  for (let t = Date.parse(start + 'T00:00:00Z'), finish = Date.parse(end + 'T00:00:00Z'); t <= finish && dates.length <= 366; t += 86400000) dates.push(new Date(t).toISOString().slice(0, 10));
  return dates.length <= 366 ? dates : [];
}
function scopeKey(subscriptionId, groups, all) {
  return `${String(subscriptionId).toLowerCase()}|${all ? '*' : [...new Set((groups || []).map(g => String(g).toLowerCase()))].sort().join(',')}`;
}
// Only accept complete, reconciled daily series from a verified Azure snapshot.
// A compact cost total alone is NOT enough to infer individual days.
function ingest(subscriptionId, snapshot) {
  if (!snapshot?.costAvailable || !Number.isFinite(Number(snapshot.totalCost))) return false;
  const period = snapshot.period || {};
  const dates = dateList(period.startDate, period.endDate);
  const rows = snapshot.dailyCost;
  if (!dates.length || !Array.isArray(rows) || !rows.length) return false;
  const totals = new Map();
  for (const row of rows) {
    if (!dates.includes(row.date) || !Number.isFinite(Number(row.amount))) return false;
    totals.set(row.date, (totals.get(row.date) || 0) + Number(row.amount));
  }
  if (!dates.every(date => totals.has(date))) return false;
  const sum = [...totals.values()].reduce((a, b) => a + b, 0);
  if (Math.abs(sum - Number(snapshot.totalCost)) > 0.02) return false;
  const scope = scopeKey(subscriptionId, snapshot.resourceGroups, snapshot.allSubscriptionResourceGroups);
  for (const date of dates) days.set(`${scope}|${date}`, { amount: Math.round(totals.get(date) * 100) / 100, currency: snapshot.currency || 'USD', asOf: snapshot.asOf });
  save(); return true;
}
function get(subscriptionId, period, groups, all) {
  const dates = dateList(period.startDate, period.endDate);
  if (!dates.length) return null;
  const scope = scopeKey(subscriptionId, groups, all);
  const entries = dates.map(date => days.get(`${scope}|${date}`));
  if (entries.some(entry => !entry)) return null;
  if (new Set(entries.map(entry => entry.currency)).size !== 1) return null;
  const total = Math.round(entries.reduce((sum, entry) => sum + entry.amount, 0) * 100) / 100;
  return { totalCost: total, currency: entries[0].currency, dailyCost: dates.map((date, i) => ({ date, amount: entries[i].amount, currency: entries[i].currency })), asOf: entries.map(entry => entry.asOf).sort()[0] };
}
module.exports = { ingest, get, dateList, scopeKey };

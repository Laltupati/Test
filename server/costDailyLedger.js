'use strict';
const fs = require('node:fs');
const path = require('node:path');
const FILE = process.env.AZURE_COST_DAILY_LEDGER_FILE || '/home/data/genai-playground-daily-cost-ledger.json';
const records = new Map();
try {
  for (const [key, value] of Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')))) records.set(key, value);
} catch (error) { if (error.code !== 'ENOENT') console.warn('[cost-ledger] load:', error.message); }
function dateList(start, end) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '') || start > end) return [];
  const begin = Date.parse(start + 'T00:00:00Z'), finish = Date.parse(end + 'T00:00:00Z');
  if (!Number.isFinite(begin) || !Number.isFinite(finish) || (finish - begin) / 86400000 > 365) return [];
  const result = [];
  for (let day = begin; day <= finish; day += 86400000) result.push(new Date(day).toISOString().slice(0, 10));
  return result;
}
function scopeKey(subscriptionId, groups, all) {
  const groupNames = [...new Set((groups || []).map(g => String(g).toLowerCase()))].sort();
  return `${String(subscriptionId).toLowerCase()}|${all ? '*' : groupNames.join(',')}`;
}
function persist() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(records)));
    fs.renameSync(tmp, FILE);
  } catch (error) { console.warn('[cost-ledger] save:', error.message); }
}
function ingest(subscriptionId, snapshot) {
  if (!snapshot?.costAvailable || !Number.isFinite(Number(snapshot.totalCost))) return false;
  const dates = dateList(snapshot.period?.startDate, snapshot.period?.endDate);
  if (!dates.length || !Array.isArray(snapshot.dailyCost) || !snapshot.dailyCost.length) return false;
  const sums = new Map();
  for (const row of snapshot.dailyCost) {
    if (!dates.includes(row.date) || !Number.isFinite(Number(row.amount))) return false;
    sums.set(row.date, (sums.get(row.date) || 0) + Number(row.amount));
  }
  if (!dates.every(date => sums.has(date))) return false;
  const total = [...sums.values()].reduce((a, b) => a + b, 0);
  if (Math.abs(total - Number(snapshot.totalCost)) > 0.02) return false;
  const scope = scopeKey(subscriptionId, snapshot.resourceGroups, snapshot.allSubscriptionResourceGroups);
  for (const date of dates) records.set(`${scope}|${date}`, {
    amount: Math.round(sums.get(date) * 100) / 100,
    currency: snapshot.currency || 'USD', asOf: snapshot.asOf,
  });
  persist();
  return true;
}
function get(subscriptionId, period, groups, all) {
  const dates = dateList(period?.startDate, period?.endDate);
  if (!dates.length) return null;
  const scope = scopeKey(subscriptionId, groups, all);
  const entries = dates.map(date => records.get(`${scope}|${date}`));
  if (entries.some(entry => !entry) || new Set(entries.map(entry => entry.currency)).size !== 1) return null;
  return {
    totalCost: Math.round(entries.reduce((sum, entry) => sum + entry.amount, 0) * 100) / 100,
    currency: entries[0].currency,
    asOf: entries.map(entry => entry.asOf).filter(Boolean).sort()[0] || null,
    dailyCost: dates.map((date, i) => ({ date, amount: entries[i].amount, currency: entries[i].currency })),
  };
}
module.exports = { ingest, get, dateList, scopeKey };

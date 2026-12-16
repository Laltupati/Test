'use strict';
// Only derive subsets when every daily amount is present and reconciles to Azure's verified total.
function dates(start, end) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '') || start > end) return [];
  const a = Date.parse(start + 'T00:00:00Z'), b = Date.parse(end + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b) || (b - a) / 86400000 > 365) return [];
  const out = [];
  for (let t = a; t <= b; t += 86400000) out.push(new Date(t).toISOString().slice(0,10));
  return out;
}
function scope(groups, all) {
  return all ? '*' : [...new Set((groups || []).map(g => String(g).toLowerCase()))].sort().join('|');
}
function derive(candidates, period, groups, all) {
  const requested = dates(period.startDate, period.endDate);
  if (!requested.length) return null;
  for (const candidate of candidates) {
    const snap = candidate?.data || candidate;
    if (!snap?.costAvailable || !Number.isFinite(Number(snap.totalCost)) || !Array.isArray(snap.dailyCost)) continue;
    if (scope(snap.resourceGroups, snap.allSubscriptionResourceGroups) !== scope(groups, all)) continue;
    const fullDates = dates(snap.period?.startDate, snap.period?.endDate);
    if (!fullDates.length || !requested.every(d => fullDates.includes(d))) continue;
    const byDay = new Map();
    let valid = true;
    for (const row of snap.dailyCost) {
      if (!fullDates.includes(row.date) || !Number.isFinite(Number(row.amount))) { valid = false; break; }
      byDay.set(row.date, (byDay.get(row.date) || 0) + Number(row.amount));
    }
    if (!valid || !fullDates.every(d => byDay.has(d))) continue;
    if (Math.abs(fullDates.reduce((sum,d) => sum + byDay.get(d),0) - Number(snap.totalCost)) > 0.02) continue;
    const dailyCost = requested.map(date => ({date, amount: Math.round(byDay.get(date)*100)/100, currency:snap.currency||'USD'}));
    return {
      configured:true, costAvailable:true, costQuerySource:'verified-historical-daily-snapshot',
      period, totalCost:Math.round(dailyCost.reduce((sum,r) => sum+r.amount,0)*100)/100,
      currency:snap.currency||'USD', dailyCost, asOf:snap.asOf,
      resourceGroups:groups, allSubscriptionResourceGroups:all,
      resourceCount:null, resourceAttributedCost:null, byService:[], byRegion:[], byResourceGroup:[], resources:[],
      stale:true, partial:true, costRefreshPending:false,
      sourceStatus:{cost:'cached',daily:'cached',distributions:'deferred'},
      warnings:['Verified historical daily costs reused from a larger cached period. Resource attribution is unavailable for this derived range.'],
    };
  }
  return null;
}
module.exports = {derive, dates, scope};

'use strict';
// Derive a historical subset ONLY from a validated, fully covered daily series.
function dates(start, end) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '') || start > end) return [];
  const from = Date.parse(start + 'T00:00:00Z'), to = Date.parse(end + 'T00:00:00Z');
  if (!Number.isFinite(from) || !Number.isFinite(to) || (to-from)/86400000 > 365) return [];
  const out=[];
  for (let t=from;t<=to;t+=86400000) out.push(new Date(t).toISOString().slice(0,10));
  return out;
}
function scope(groups, all) {
  return all ? '*' : [...new Set((groups||[]).map(x=>String(x).toLowerCase()))].sort().join('|');
}
function derive(candidates, period, groups, all) {
  const needed=dates(period.startDate,period.endDate);
  if (!needed.length) return null;
  for (const candidate of candidates) {
    const s=candidate?.data || candidate;
    if (!s?.costAvailable || !Number.isFinite(Number(s.totalCost)) || !s.period || !Array.isArray(s.dailyCost)) continue;
    if (scope(s.resourceGroups,s.allSubscriptionResourceGroups)!==scope(groups,all)) continue;
    const covered=dates(s.period.startDate,s.period.endDate);
    if (!covered.length || !needed.every(d=>covered.includes(d))) continue;
    const daily=new Map();
    let valid=true;
    for (const row of s.dailyCost) {
      if (!covered.includes(row.date) || !Number.isFinite(Number(row.amount))) {valid=false;break;}
      daily.set(row.date,(daily.get(row.date)||0)+Number(row.amount));
    }
    if (!valid || !covered.every(d=>daily.has(d))) continue;
    const full=covered.reduce((sum,d)=>sum+daily.get(d),0);
    if (Math.abs(full-Number(s.totalCost))>0.02) continue;
    const rows=needed.map(date=>({date,amount:Math.round(daily.get(date)*100)/100,currency:s.currency||'USD'}));
    return {
      configured:true,costAvailable:true,costQuerySource:'verified-historical-daily-snapshot',
      period:{...period},totalCost:Math.round(rows.reduce((sum,r)=>sum+r.amount,0)*100)/100,
      currency:s.currency||'USD',dailyCost:rows,asOf:s.asOf,
      resourceGroups:groups,allSubscriptionResourceGroups:all,stale:true,partial:true,
      costRefreshPending:false,resourceAttributedCost:null,resourceCount:null,
      byService:[],byRegion:[],byResourceGroup:[],resources:[],
      sourceStatus:{cost:'cached',daily:'cached',distributions:'deferred'},
      warnings:['Verified historical daily costs reused from a larger cached period. Resource attribution is not available for this derived range.'],
    };
  }
  return null;
}
module.exports={derive,dates,scope};

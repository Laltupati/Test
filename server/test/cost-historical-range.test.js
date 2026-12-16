const test=require('node:test');
const assert=require('node:assert/strict');
const {derive}=require('../costHistoricalRange');
const snap={costAvailable:true,totalCost:30,currency:'USD',asOf:'2026-12-16T00:00:00Z',period:{startDate:'2026-12-01',endDate:'2026-12-03'},resourceGroups:[],allSubscriptionResourceGroups:true,dailyCost:[{date:'2026-12-01',amount:10},{date:'2026-12-02',amount:15},{date:'2026-12-03',amount:5}]};
test('subset of validated larger range uses no Azure query',()=>{
 const result=derive([snap],{startDate:'2026-12-02',endDate:'2026-12-03'},[],true);
 assert.equal(result.totalCost,20);
 assert.equal(result.costQuerySource,'verified-historical-daily-snapshot');
});
test('missing coverage never invents costs',()=>assert.equal(derive([snap],{startDate:'2026-12-02',endDate:'2026-12-04'},[],true),null));
test('unreconciled daily rows cannot be used',()=>assert.equal(derive([{...snap,totalCost:31}],{startDate:'2026-12-02',endDate:'2026-12-03'},[],true),null));
test('scope mismatch cannot leak amounts',()=>assert.equal(derive([snap],{startDate:'2026-12-02',endDate:'2026-12-03'},['rg1'],false),null));

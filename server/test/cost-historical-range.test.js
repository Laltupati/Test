const test=require('node:test');
const assert=require('node:assert/strict');
const {derive}=require('../costHistoricalRange');
const snap={costAvailable:true,totalCost:30,currency:'USD',asOf:'2026-12-16T00:00:00Z',period:{startDate:'2026-12-01',endDate:'2026-12-03'},resourceGroups:[],allSubscriptionResourceGroups:true,dailyCost:[{date:'2026-12-01',amount:10},{date:'2026-12-02',amount:15},{date:'2026-12-03',amount:5}]};
test('verified overlapping dates are aggregated without Azure',()=>assert.equal(derive([snap],{startDate:'2026-12-02',endDate:'2026-12-03'},[],true).totalCost,20));
test('missing coverage cannot be represented as a cost',()=>assert.equal(derive([snap],{startDate:'2026-12-02',endDate:'2026-12-04'},[],true),null));
test('unreconciled daily records are rejected',()=>assert.equal(derive([{...snap,totalCost:31}],{startDate:'2026-12-02',endDate:'2026-12-03'},[],true),null));
test('mismatched scopes are rejected',()=>assert.equal(derive([snap],{startDate:'2026-12-02',endDate:'2026-12-03'},['rg1'],false),null));

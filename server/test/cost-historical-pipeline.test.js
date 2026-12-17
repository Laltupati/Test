'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'cost-history-test-'));
process.env.AZURE_COST_DAILY_LEDGER_FILE=path.join(temp,'ledger.json');
process.env.AZURE_COST_COLLECTION_JOBS_FILE=path.join(temp,'jobs.json');
const ledger=require('../costDailyLedger'),worker=require('../costCollectionWorker');
test('validated daily data persists and can answer overlapping range',()=>{
 const snapshot={costAvailable:true,totalCost:30,currency:'USD',asOf:new Date().toISOString(),period:{startDate:'2026-12-01',endDate:'2026-12-03'},resourceGroups:[],allSubscriptionResourceGroups:true,dailyCost:[{date:'2026-12-01',amount:10},{date:'2026-12-02',amount:15},{date:'2026-12-03',amount:5}]};
 assert.equal(ledger.ingest('sub1',snapshot),true);assert.equal(ledger.get('sub1',{startDate:'2026-12-02',endDate:'2026-12-03'},[],true).totalCost,20);
 assert.equal(ledger.get('sub1',{startDate:'2026-12-02',endDate:'2026-12-04'},[],true),null);
});
test('different historical jobs are serialized',async()=>{let active=0,max=0,done=0;worker.register(async()=>{active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,10));active--;done++;return{complete:true};});for(let i=0;i<6;i++)worker.schedule('job-'+i,{startDate:'2026-10-01',endDate:'2026-10-10'});await new Promise(r=>setTimeout(r,220));assert.equal(done,6);assert.equal(max,1);});

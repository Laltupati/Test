const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
process.env.AZURE_COST_COLLECTION_JOBS_FILE=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'serial-cost-')),'jobs.json');
const worker=require('../costCollectionWorker');
test('only one historical job executes at a time',async()=>{
 let active=0,max=0,done=0;
 worker.register(async()=>{active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,12));active--;done++;return {complete:true};});
 for(let i=0;i<8;i++)worker.schedule('job-'+i,{startDate:'2026-10-01',endDate:'2026-10-10'});
 await new Promise(r=>setTimeout(r,250));
 assert.equal(done,8);assert.equal(max,1);
});

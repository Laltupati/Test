'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cost-worker-')), 'jobs.json');
process.env.AZURE_COST_COLLECTION_JOBS_FILE = file;
const worker = require('../costCollectionWorker');
test('registered worker executes queued historical job and removes completed job', async () => {
  let calls = 0;
  worker.register(async job => { calls++; assert.equal(job.startDate,'2026-11-01'); return {complete:true}; });
  worker.schedule('test-sub:2026-11-01|2026-11-02',{startDate:'2026-11-01',endDate:'2026-11-02'});
  await new Promise(resolve => setTimeout(resolve,50));
  assert.equal(calls,1);
  assert.equal(worker.status('test-sub:2026-11-01|2026-11-02'),null);
});

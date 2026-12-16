'use strict';
const fs = require('node:fs');
const path = require('node:path');
const FILE = process.env.AZURE_COST_COLLECTION_JOBS_FILE || '/home/data/genai-playground-cost-collection-jobs.json';
const jobs = new Map();
const timers = new Map();
let handler;
let running = false;
let cooldownUntil = 0;
try { for (const j of JSON.parse(fs.readFileSync(FILE, 'utf8'))) if (j?.key) jobs.set(j.key,j); }
catch (e) { if (e.code !== 'ENOENT') console.warn('[cost-worker] restore failed:',e.message); }
function persist() {
  fs.mkdirSync(path.dirname(FILE),{recursive:true});
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp,JSON.stringify([...jobs.values()]));
  fs.renameSync(tmp,FILE);
}
function arm() {
  if (!handler || running || timers.size || !jobs.size) return;
  const job = [...jobs.values()].sort((a,b)=>(a.nextAt||0)-(b.nextAt||0))[0];
  const wait = Math.max(0,Math.max(job.nextAt||0,cooldownUntil)-Date.now());
  const timer = setTimeout(async () => {
    timers.delete(job.key);
    if (running || !jobs.has(job.key)) { arm(); return; }
    running = true;
    try {
      console.info('[cost-worker] Attempt',job.key,'attempt',(job.attempts||0)+1);
      const result = await handler({...job});
      if (result?.complete) { jobs.delete(job.key); persist(); console.info('[cost-worker] Completed',job.key); }
      else if (result?.terminal) { jobs.delete(job.key); persist(); console.error('[cost-worker] Terminal',job.key,result.reason); }
      else {
        job.attempts=(job.attempts||0)+1;
        const backoff=Math.min(30*60000,60000*2**Math.min(job.attempts-1,5));
        const retry=Math.max(backoff,Number(result?.retryAfterMs)||0);
        cooldownUntil=Math.max(cooldownUntil,Date.now()+Math.max(0,Number(result?.retryAfterMs)||0));
        job.nextAt=Date.now()+retry; persist();
        console.warn('[cost-worker] Retrying',job.key,'in seconds',Math.ceil(retry/1000));
      }
    } catch (e) {
      job.attempts=(job.attempts||0)+1;
      job.nextAt=Date.now()+Math.min(30*60000,60000*2**Math.min(job.attempts-1,5));
      persist(); console.error('[cost-worker] Failed',job.key,e.message);
    } finally { running=false; arm(); }
  },wait);
  timer.unref?.(); timers.set(job.key,timer);
}
function register(fn) { if(typeof fn!=='function')throw new TypeError('handler required'); handler=fn;arm(); }
function schedule(key,dates) { if(!jobs.has(key)){jobs.set(key,{key,...dates,attempts:0,nextAt:Date.now()});persist();}arm();return {...jobs.get(key)}; }
function status(key){return jobs.has(key)?{...jobs.get(key)}:null;}
module.exports={register,schedule,status};

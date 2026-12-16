'use strict';
// Durable, process-local single-flight retry scheduler for historical Cost Management ranges.
// Jobs persist on App Service storage; a subsequent request resumes them after a restart.
const fs = require('fs');
const path = require('path');
const FILE = process.env.AZURE_COST_COLLECTION_JOBS_FILE || '/home/data/genai-playground-cost-collection-jobs.json';
const timers = new Map();
const jobs = new Map();
try {
  const stored = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  for (const job of stored) if (job && job.key && job.startDate && job.endDate) jobs.set(job.key, job);
} catch (error) { if (error.code !== 'ENOENT') console.warn('[cost-worker] restore:', error.message); }
function persist() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...jobs.values()]));
    fs.renameSync(tmp, FILE);
  } catch (error) { console.warn('[cost-worker] persist:', error.message); }
}
function schedule(key, dates, run, delayMs = 0) {
  if (timers.has(key)) return;
  const existing = jobs.get(key);
  const job = existing || { key, ...dates, attempts: 0, nextAt: Date.now() };
  jobs.set(key, job); persist();
  const delay = Math.max(0, Math.min(24 * 3600000, Math.max(delayMs, job.nextAt - Date.now())));
  const timer = setTimeout(async () => {
    try {
      const outcome = await run();
      if (outcome?.complete) { jobs.delete(key); persist(); return; }
      job.attempts = (job.attempts || 0) + 1;
      const backoff = Math.min(30 * 60000, 60000 * 2 ** Math.min(job.attempts - 1, 5));
      job.nextAt = Date.now() + Math.max(backoff, Number(outcome?.retryAfterMs || 0));
      persist();
    } catch (error) {
      job.attempts = (job.attempts || 0) + 1;
      job.nextAt = Date.now() + Math.min(30 * 60000, 60000 * 2 ** Math.min(job.attempts - 1, 5));
      persist();
      console.warn('[cost-worker] collection retry:', error.message);
    } finally {
      timers.delete(key);
      if (jobs.has(key)) schedule(key, dates, run);
    }
  }, delay);
  if (timer.unref) timer.unref();
  timers.set(key, timer);
}
function complete(key) {
  jobs.delete(key); persist();
  const timer = timers.get(key);
  if (timer) clearTimeout(timer);
  timers.delete(key);
}
module.exports = { schedule, complete };

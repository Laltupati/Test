'use strict';
// Retryable App Service collection queue. State survives restarts when /home/data is persistent.
// A registered handler resumes pending jobs when the Node application starts.
const fs = require('node:fs');
const path = require('node:path');
const FILE = process.env.AZURE_COST_COLLECTION_JOBS_FILE || '/home/data/genai-playground-cost-collection-jobs.json';
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const jobs = new Map();
const timers = new Map();
let handler = null;
try {
  for (const job of JSON.parse(fs.readFileSync(FILE, 'utf8'))) {
    if (job && typeof job.key === 'string' && job.startDate && job.endDate) jobs.set(job.key, job);
  }
} catch (error) { if (error.code !== 'ENOENT') console.warn('[cost-worker] Unable to restore jobs:', error.message); }
function persist() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...jobs.values()]));
    fs.renameSync(tmp, FILE);
  } catch (error) { console.error('[cost-worker] Unable to persist jobs:', error.message); }
}
function backoff(attempts, retryAfterMs = 0) {
  const exponential = Math.min(MAX_BACKOFF_MS, 60000 * (2 ** Math.min(Math.max(0, attempts - 1), 5)));
  return Math.max(exponential, Number.isFinite(Number(retryAfterMs)) ? Math.max(0, Number(retryAfterMs)) : 0);
}
function arm(key) {
  if (!handler || timers.has(key) || !jobs.has(key)) return;
  const job = jobs.get(key);
  const delay = Math.max(0, Math.min(24 * 3600000, Number(job.nextAt || 0) - Date.now()));
  const timer = setTimeout(async () => {
    // Keep the timer registered until work completes to avoid concurrent execution.
    try {
      console.info('[cost-worker] Attempt', job.key, 'attempt', (job.attempts || 0) + 1);
      const outcome = await handler({ ...job });
      if (outcome?.complete) {
        jobs.delete(key); persist();
        console.info('[cost-worker] Completed', key);
      } else if (outcome?.terminal) {
        jobs.delete(key); persist();
        console.error('[cost-worker] Terminal failure', key, outcome.reason || 'unknown');
      } else {
        job.attempts = (job.attempts || 0) + 1;
        job.nextAt = Date.now() + backoff(job.attempts, outcome?.retryAfterMs);
        persist();
        console.warn('[cost-worker] Retrying', key, 'in seconds', Math.ceil((job.nextAt - Date.now()) / 1000));
      }
    } catch (error) {
      job.attempts = (job.attempts || 0) + 1;
      job.nextAt = Date.now() + backoff(job.attempts, error.retryAfterMs);
      persist();
      console.warn('[cost-worker] Retry after failure', key, error.message);
    } finally {
      timers.delete(key);
      if (jobs.has(key)) arm(key);
    }
  }, delay);
  timer.unref?.();
  timers.set(key, timer);
}
function register(fn) {
  if (typeof fn !== 'function') throw new TypeError('Cost collection handler must be a function');
  handler = fn;
  for (const key of jobs.keys()) arm(key);
  console.info('[cost-worker] Registered; pending jobs:', jobs.size);
}
function schedule(key, dates, _legacyRun, delayMs = 0) {
  if (!jobs.has(key)) {
    jobs.set(key, { key, ...dates, attempts: 0, nextAt: Date.now() + Math.max(0, delayMs) });
    persist();
  }
  arm(key);
  return { ...jobs.get(key) };
}
function complete(key) {
  jobs.delete(key); persist();
  const timer = timers.get(key);
  if (timer) clearTimeout(timer);
  timers.delete(key);
}
function status(key) { return jobs.has(key) ? { ...jobs.get(key) } : null; }
module.exports = { register, schedule, complete, status };

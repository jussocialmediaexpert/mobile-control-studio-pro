const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const HUB_DIR = __dirname;
const CONFIG_PATH = path.join(HUB_DIR, 'config.json');

const DEFAULT_CONFIG = {
  concurrency: 6,
  timeoutMs: 15000,
  retries: 2,
  jitterMinMs: 200,
  jitterMaxMs: 1200,
  autoReconnect: true,
  connectionMode: 'auto',
  screenId: 0,
  perLine: 'auto',
  quality: 'hd1080',
  screenOff: true,
  gridMode: false,
  fleetView: 'auto', // 'auto' | 'cards' | 'table'
  profiles: [
    {
      name: 'Privacy Grid (Low-Res)',
      connectionMode: 'auto',
      perLine: '4',
      quality: 'hd1080',
      screenOff: true,
      gridMode: true,
    },
    {
      name: 'HD Control (1080p)',
      connectionMode: 'auto',
      perLine: 'auto',
      quality: 'hd1080',
      screenOff: false,
      gridMode: false,
    },
  ],
};

// In-memory ring buffer for Activity Log
const MAX_ACTIVITY = 600;
const activityLog = [];
let activitySeq = 1;

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
        profiles: Array.isArray(parsed.profiles) ? parsed.profiles : DEFAULT_CONFIG.profiles,
      };
    }
  } catch (_) {}
  return { ...DEFAULT_CONFIG };
}

function saveConfig(patch = {}) {
  const current = loadConfig();
  const next = {
    ...current,
    ...patch,
    concurrency: Math.max(1, Math.min(24, parseInt(patch.concurrency ?? current.concurrency, 10) || 6)),
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function recordActivity({ device = 'System', key = '', action = '', status = 'ok', ms = 0, output = '' }) {
  const entry = {
    id: activitySeq++,
    ts: new Date().toISOString(),
    device: String(device),
    key: String(key || ''),
    action: String(action),
    status: String(status), // 'ok' | 'fail' | 'info' | 'warn'
    ms: Math.max(0, Math.round(ms || 0)),
    output: String(output || '').slice(0, 300),
  };
  activityLog.unshift(entry);
  if (activityLog.length > MAX_ACTIVITY) activityLog.length = MAX_ACTIVITY;
  return entry;
}

function getActivityLog(limit = 200) {
  return activityLog.slice(0, Math.max(1, Math.min(limit, MAX_ACTIVITY)));
}

function clearActivityLog() {
  activityLog.length = 0;
}

function csvCell(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function exportActivityCsv() {
  const header = ['Timestamp', 'Device', 'Serial', 'Action', 'Status', 'DurationMs', 'Output'];
  const rows = activityLog.map((e) => [
    e.ts, e.device, e.key, e.action, e.status, e.ms, e.output,
  ].map(csvCell).join(','));
  return [header.join(','), ...rows].join('\r\n');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function randomJitter(minMs, maxMs) {
  if (!maxMs || maxMs <= 0) return 0;
  const lo = Math.max(0, minMs || 0);
  const hi = Math.max(lo, maxMs);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function execFilePromise(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (err.killed && err.signal === 'SIGTERM')
          ? `Timeout after ${timeoutMs}ms`
          : (stderr || stdout || err.message || 'Command failed').trim();
        return reject(new Error(msg));
      }
      resolve((stdout || '').trim());
    });
  });
}

/**
 * Execute an async task with per-attempt timeout and retries with exponential backoff.
 */
async function runWithRetry(taskFn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const retries = opts.retries ?? 2;
  const backoffMs = opts.backoffMs ?? 450;

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
          if (!done) {
            done = true;
            reject(new Error(`Timeout after ${timeoutMs}ms`));
          }
        }, timeoutMs);

        Promise.resolve()
          .then(() => taskFn(attempt))
          .then((val) => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              resolve(val);
            }
          })
          .catch((err) => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              reject(err);
            }
          });
      });
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delay = backoffMs * Math.pow(2, attempt);
        await sleep(delay);
      }
    }
  }
  throw lastErr || new Error('Task failed');
}

function runAdbWithRetry(adbBin, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const retries = opts.retries ?? 2;
  const backoffMs = opts.backoffMs ?? 450;
  return runWithRetry(() => execFilePromise(adbBin, args, timeoutMs), { timeoutMs: timeoutMs + 500, retries, backoffMs });
}

/**
 * Run an async operation across multiple devices with:
 * - bounded concurrency (default 6, configurable)
 * - random start jitter (default 200-1200ms)
 * - per-device timeout (default 15000ms) + 2 retries with backoff
 * - structured per-device results: { key, displayName, ok, ms, output, error }
 */
async function runBulkOnDevices(devices, taskFn, opts = {}) {
  const cfg = opts.ignoreConfig ? DEFAULT_CONFIG : loadConfig();
  const concurrency = Math.max(1, opts.concurrency ?? cfg.concurrency ?? 6);
  const timeoutMs = opts.timeoutMs ?? cfg.timeoutMs ?? 15000;
  const retries = opts.retries ?? cfg.retries ?? 2;
  const backoffMs = opts.backoffMs ?? 400;
  const jitterMinMs = opts.jitterMinMs ?? cfg.jitterMinMs ?? 200;
  const jitterMaxMs = opts.jitterMaxMs ?? cfg.jitterMaxMs ?? 1200;
  const actionName = opts.actionName || 'bulk_action';
  const shouldLog = opts.log !== false;

  const results = new Array(devices.length);
  let cursor = 0;

  async function worker() {
    while (cursor < devices.length) {
      const idx = cursor++;
      const dev = devices[idx];
      const jitter = randomJitter(jitterMinMs, jitterMaxMs);
      if (jitter > 0) await sleep(jitter);

      const t0 = Date.now();
      try {
        const out = await runWithRetry((attempt) => taskFn(dev, idx, attempt), { timeoutMs, retries, backoffMs });
        const ms = Date.now() - t0;
        const outputStr = typeof out === 'string' ? out : (out === undefined || out === null ? 'OK' : JSON.stringify(out));
        results[idx] = {
          key: dev.key,
          displayName: dev.displayName || dev.model || dev.key,
          ok: true,
          ms,
          output: outputStr,
        };
        if (shouldLog) {
          recordActivity({ device: results[idx].displayName, key: dev.key, action: actionName, status: 'ok', ms, output: outputStr });
        }
      } catch (err) {
        const ms = Date.now() - t0;
        const errMsg = err && err.message ? err.message : String(err);
        results[idx] = {
          key: dev.key,
          displayName: dev.displayName || dev.model || dev.key,
          ok: false,
          ms,
          output: '',
          error: errMsg,
        };
        if (shouldLog) {
          recordActivity({ device: results[idx].displayName, key: dev.key, action: actionName, status: 'fail', ms, output: errMsg });
        }
      }
    }
  }

  const workerCount = Math.min(concurrency, Math.max(1, devices.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

module.exports = {
  CONFIG_PATH,
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
  recordActivity,
  getActivityLog,
  clearActivityLog,
  exportActivityCsv,
  runWithRetry,
  runAdbWithRetry,
  runBulkOnDevices,
};

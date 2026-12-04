const test = require('node:test');
const assert = require('node:assert/strict');
const runner = require('../adb-runner');

test('runBulkOnDevices enforces bounded concurrency limit', async () => {
  const devices = Array.from({ length: 12 }, (_, i) => ({ key: `dev${i}`, displayName: `Device ${i}` }));
  let active = 0;
  let maxActive = 0;

  const results = await runner.runBulkOnDevices(
    devices,
    async (dev) => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return `done:${dev.key}`;
    },
    { concurrency: 3, jitterMinMs: 0, jitterMaxMs: 0, retries: 0, log: false, ignoreConfig: true }
  );

  assert.equal(results.length, 12);
  assert.ok(maxActive <= 3, `Expected maxActive <= 3, got ${maxActive}`);
  assert.ok(maxActive >= 2, `Expected concurrent execution, got maxActive=${maxActive}`);
  assert.ok(results.every((r) => r.ok && typeof r.ms === 'number' && r.output.startsWith('done:')));
});

test('runWithRetry retries transient failures with backoff and succeeds', async () => {
  let attempts = 0;
  const val = await runner.runWithRetry(
    async () => {
      attempts++;
      if (attempts < 3) throw new Error('transient error');
      return 'recovered';
    },
    { timeoutMs: 500, retries: 2, backoffMs: 25 }
  );

  assert.equal(val, 'recovered');
  assert.equal(attempts, 3);
});

test('runWithRetry enforces per-device timeout and fails after max retries', async () => {
  let attempts = 0;
  await assert.rejects(
    () => runner.runWithRetry(
      async () => {
        attempts++;
        await new Promise((r) => setTimeout(r, 300));
        return 'too-late';
      },
      { timeoutMs: 40, retries: 2, backoffMs: 15 }
    ),
    /Timeout after 40ms/
  );
  assert.equal(attempts, 3);
});

test('runBulkOnDevices isolates failures and returns per-device ok/fail/ms/output', async () => {
  const devices = [
    { key: 'ok1', displayName: 'Phone 1' },
    { key: 'bad1', displayName: 'Phone 2' },
    { key: 'ok2', displayName: 'Phone 3' },
  ];

  const results = await runner.runBulkOnDevices(
    devices,
    async (dev) => {
      if (dev.key === 'bad1') throw new Error('device offline');
      return `success-${dev.key}`;
    },
    { concurrency: 2, jitterMinMs: 0, jitterMaxMs: 0, retries: 1, backoffMs: 10, log: false, ignoreConfig: true }
  );

  assert.equal(results[0].ok, true);
  assert.equal(results[0].output, 'success-ok1');
  assert.equal(results[1].ok, false);
  assert.match(results[1].error, /device offline/);
  assert.equal(results[2].ok, true);
  assert.equal(results[2].output, 'success-ok2');
});

test('runBulkOnDevices applies random start jitter within configured window', async () => {
  const devices = [{ key: 'j1', displayName: 'Jitter Phone' }];
  const t0 = Date.now();
  const res = await runner.runBulkOnDevices(
    devices,
    async () => 'ok',
    { concurrency: 1, jitterMinMs: 40, jitterMaxMs: 80, retries: 0, log: false, ignoreConfig: true }
  );
  const elapsed = Date.now() - t0;
  assert.equal(res[0].ok, true);
  assert.ok(elapsed >= 35, `Expected elapsed >= 35ms with jitter, got ${elapsed}ms`);
});

test('activity log records entries and exports valid escaped CSV', () => {
  runner.clearActivityLog();
  runner.recordActivity({ device: 'Phone "A", 1', key: 'SN001', action: 'mute_all', status: 'ok', ms: 120, output: 'Muted, ok' });
  runner.recordActivity({ device: 'Phone B', key: 'SN002', action: 'fix_fb', status: 'fail', ms: 500, output: 'Timeout' });

  const entries = runner.getActivityLog(10);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].key, 'SN002');

  const csv = runner.exportActivityCsv();
  assert.match(csv, /^Timestamp,Device,Serial,Action,Status,DurationMs,Output/);
  assert.match(csv, /"Phone ""A"", 1"/);
  assert.match(csv, /"Muted, ok"/);
});

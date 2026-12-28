// The jobs that need the registry's database are paused while there is none,
// instead of being red every hour. This keeps "paused" from outliving that:
// it fails if a live database is recorded and any schedule is still off.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const { SERVICES } = require('../tools/deploy-drift/services.js');
const { hasLiveDatabase, MANAGED_DATABASES } = require('../tools/db-health/probes.js');

const JOBS = ['db-backup.yml', 'db-health.yml', 'weekly-insights.yml'];

test('hasLiveDatabase: a database marked gone does not count', () => {
  assert.equal(hasLiveDatabase({ a: { goneSince: '2026-12-28' } }), false);
  assert.equal(hasLiveDatabase({ a: { goneSince: '2026-12-28' }, b: {} }), true);
});

test('database jobs are scheduled exactly when there is a database', () => {
  for (const file of JOBS) {
    const on = YAML.parse(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', file), 'utf8')).on;
    assert.ok('workflow_dispatch' in on, `${file} can still be run by hand`);
    assert.equal(
      Boolean(on.schedule),
      hasLiveDatabase(MANAGED_DATABASES),
      `${file}: restore its schedule (the comment in the file has it) when a database is back, and pause it only when there is none`
    );
  }
});

test('no service is still marked suspended once there is a database', () => {
  if (!hasLiveDatabase(MANAGED_DATABASES)) return;
  assert.deepEqual(
    Object.keys(SERVICES).filter((name) => SERVICES[name].suspendedSince),
    [],
    'deploy main, then remove suspendedSince from tools/deploy-drift/services.js so the drift jobs check the service again'
  );
});

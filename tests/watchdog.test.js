'use strict';
// Regression tests for tools/watchdog/check.js — no real actionlint binary
// or network access needed; execFn/fetchImpl are both injectable, same
// convention as this account's other dependency-injected test harnesses
// (ported alongside the tool itself from KOS's tests/tools/watchdog-check.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  listWorkflowFiles,
  hasScheduleTrigger,
  runActionlint,
  checkScheduledWorkflowRuns,
  buildWatchdogReport,
  publishWatchdogReport
} = require('../tools/watchdog/check.js');

const SIMPLE_WORKFLOW = 'name: Simple\non:\n  push:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: []\n';
const SCHEDULED_WORKFLOW = "name: Scheduled\non:\n  schedule:\n    - cron: '0 7 * * *'\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: []\n";

function makeWorkflowsDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tso-watchdog-test-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

test('listWorkflowFiles finds .yml/.yaml files, sorted, ignores everything else', () => {
  const dir = makeWorkflowsDir({ 'z.yml': SIMPLE_WORKFLOW, 'a.yaml': SIMPLE_WORKFLOW, 'notes.txt': 'x' });
  assert.deepEqual(listWorkflowFiles(dir), ['a.yaml', 'z.yml']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listWorkflowFiles returns [] rather than throwing when the dir does not exist', () => {
  assert.deepEqual(listWorkflowFiles('/no/such/dir'), []);
});

test('hasScheduleTrigger detects a real schedule: block, not a false positive elsewhere', () => {
  assert.equal(hasScheduleTrigger(SCHEDULED_WORKFLOW), true);
  assert.equal(hasScheduleTrigger(SIMPLE_WORKFLOW), false);
  assert.equal(hasScheduleTrigger('# a schedule change\non:\n  push:\n'), false);
});

test('runActionlint: every file reports clean when actionlint exits 0', () => {
  const dir = makeWorkflowsDir({ 'a.yml': SIMPLE_WORKFLOW, 'b.yml': SIMPLE_WORKFLOW });
  const results = runActionlint(dir, { execFn: () => '' });
  assert.equal(results['a.yml'].length, 0);
  assert.equal(results['b.yml'].length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runActionlint: findings are attributed to the specific file actionlint named, not every file', () => {
  const dir = makeWorkflowsDir({ 'good.yml': SIMPLE_WORKFLOW, 'bad.yml': SIMPLE_WORKFLOW });
  const fakeExec = () => {
    const err = new Error('exit 1');
    err.stdout = '.github/workflows/bad.yml:3:5: unexpected key "foo"\n';
    err.stderr = '';
    throw err;
  };
  const results = runActionlint(dir, { execFn: fakeExec });
  assert.equal(results['bad.yml'].length, 1);
  assert.ok(results['bad.yml'][0].includes('unexpected key'));
  assert.equal(results['good.yml'].length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runActionlint: a missing/unspawnable binary is a finding on every file, never silently reported clean', () => {
  const dir = makeWorkflowsDir({ 'a.yml': SIMPLE_WORKFLOW, 'b.yml': SIMPLE_WORKFLOW });
  const fakeExec = () => {
    const err = new Error('spawnSync actionlint ENOENT');
    err.code = 'ENOENT';
    throw err;
  };
  const results = runActionlint(dir, { execFn: fakeExec });
  assert.equal(results['a.yml'].length, 1);
  assert.equal(results['b.yml'].length, 1);
  assert.ok(results['a.yml'][0].includes('could not run actionlint'));
  fs.rmSync(dir, { recursive: true, force: true });
});

// Answers the calls checkScheduledWorkflowRuns makes about one workflow: its
// last scheduled run, when its file last changed, and whether it is switched on.
const NOW_RUNS = new Date('2026-12-29T15:00:00Z');
function fakeGitHub({ run = null, changedAt = '2026-01-01T00:00:00Z', state = 'active' }, calls = []) {
  return async (url) => {
    calls.push(url);
    const body = url.includes('/runs?') ? { workflow_runs: run ? [{ html_url: 'https://x/run', ...run }] : [] }
      : url.includes('/commits?') ? [{ commit: { committer: { date: changedAt } } }]
        : { state };
    return { ok: true, status: 200, json: async () => body };
  };
}
async function runFindings(cron, github) {
  const dir = makeWorkflowsDir({ 'w.yml': SCHEDULED_WORKFLOW.replace(/cron: '[^']*'/, `cron: '${cron}'`), 'push.yml': SIMPLE_WORKFLOW });
  const findings = await checkScheduledWorkflowRuns('o', 'r', 'tok', { dir, fetchImpl: fakeGitHub(github), now: NOW_RUNS });
  fs.rmSync(dir, { recursive: true, force: true });
  return findings;
}
const ranAt = (created_at, conclusion = 'success') => ({ run: { created_at, conclusion } });

test('checkScheduledWorkflowRuns only queries workflows that actually declare a schedule trigger', async () => {
  const dir = makeWorkflowsDir({ 'scheduled.yml': SCHEDULED_WORKFLOW, 'push-only.yml': SIMPLE_WORKFLOW });
  const calls = [];
  const findings = await checkScheduledWorkflowRuns('o', 'r', 'tok', { dir, fetchImpl: fakeGitHub(ranAt('2026-12-29T08:00:00Z'), calls), now: NOW_RUNS });
  assert.ok(calls.length > 0 && calls.every((u) => u.includes('/scheduled.yml')));
  assert.deepEqual(findings, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a scheduled workflow whose last run failed is a finding, with its link', async () => {
  const [found, ...rest] = await runFindings('0 7 * * *', ranAt('2026-12-29T08:00:00Z', 'failure'));
  assert.equal(rest.length, 0);
  assert.equal(found.file, 'w.yml');
  assert.match(found.issue, /concluded 'failure' \(https:\/\/x\/run\)/);
});

test('a workflow that stopped firing is a finding, though its last run succeeded', async () => {
  for (const [cron, lastOnTime, stopped] of [
    ['0 * * * *', '2026-12-28T15:00:00Z', '2026-12-26T14:00:00Z'], // hourly
    ['15 9 * * *', '2026-12-27T09:15:00Z', '2026-12-26T09:15:00Z'], // daily
    ['0 6 * * 2', '2026-12-21T15:00:00Z', '2026-12-15T06:00:00Z'], // weekly
    ['0 4 1 * *', '2026-12-01T04:00:00Z', '2026-11-01T04:00:00Z'], // monthly
  ]) {
    assert.deepEqual(await runFindings(cron, ranAt(lastOnTime)), [], `${cron}: only late`);
    const [found] = await runFindings(cron, ranAt(stopped));
    assert.match(found ? found.issue : 'nothing found', new RegExp(`has stopped running: .*${stopped.slice(0, 10)}`), cron);
  }
});

test('a schedule that never ran is a finding, unless it is too new to have come round', async () => {
  const [found] = await runFindings('0 7 * * *', {});
  assert.match(found.issue, /never had a scheduled run/);
  assert.deepEqual(await runFindings('0 7 * * *', { changedAt: '2026-12-29T13:00:00Z' }), []);
});

test('a schedule that cannot be read is a finding, never a pass', async () => {
  const [found] = await runFindings('whenever', ranAt('2026-12-29T08:00:00Z'));
  assert.match(found.issue, /could not check/);
});

test('a workflow that is switched off is a finding, even if its last run succeeded today', async () => {
  for (const state of ['disabled_inactivity', 'disabled_manually']) {
    const findings = await runFindings('0 7 * * *', { ...ranAt('2026-12-29T08:00:00Z'), state });
    assert.equal(findings.length, 1);
    assert.ok(findings[0].issue.includes(`state: '${state}'`));
  }
});

test('runActionlint: a crash that names no file is a finding on every file, not clean', () => {
  const dir = makeWorkflowsDir({ 'a.yml': SIMPLE_WORKFLOW, 'b.yml': SIMPLE_WORKFLOW });
  const execFn = () => { throw Object.assign(new Error('exit 2'), { status: 2, stderr: 'panic: runtime error' }); };
  const results = runActionlint(dir, { execFn });
  for (const f of ['a.yml', 'b.yml']) assert.match(results[f][0], /without naming a file: panic/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('checkScheduledWorkflowRuns reports a non-2xx API response as a finding rather than throwing', async () => {
  const dir = makeWorkflowsDir({ 'scheduled.yml': SCHEDULED_WORKFLOW });
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({}) });
  const findings = await checkScheduledWorkflowRuns('o', 'r', 'bad-token', { dir, fetchImpl });
  assert.equal(findings.length, 1);
  assert.ok(findings[0].issue.includes('401'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buildWatchdogReport reports both sections clean when there is nothing to flag', () => {
  const body = buildWatchdogReport({ yamlFindings: { 'a.yml': [] }, runFindings: [], checkedAt: '2026-01-01T00:00:00.000Z' });
  assert.ok(body.includes('Every `.github/workflows/*.yml` file is valid'));
  assert.ok(body.includes("Every scheduled workflow is running on time"));
});

test('buildWatchdogReport lists a specific bad file and a specific bad run when both are present', () => {
  const body = buildWatchdogReport({
    yamlFindings: { 'bad.yml': ['bad.yml:1: some error'], 'good.yml': [] },
    runFindings: [{ file: 'sched.yml', issue: "last scheduled run concluded 'failure'" }],
    checkedAt: '2026-01-01T00:00:00.000Z'
  });
  assert.ok(body.includes('bad.yml') && body.includes('some error'));
  assert.ok(!body.includes('good.yml'));
  assert.ok(body.includes('sched.yml') && body.includes('failure'));
});

test('publishWatchdogReport creates the pinned issue on the very first run', async () => {
  const calls = { list: [], create: [], update: [] };
  const fetchImpl = async (url, opts = {}) => {
    if (!opts.method) { calls.list.push(url); return { ok: true, json: async () => [] }; }
    if (opts.method === 'POST') {
      calls.create.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ number: 1, html_url: 'https://github.com/fake/fake/issues/1' }) };
    }
    calls.update.push(opts.body);
    return { ok: true, json: async () => ({}) };
  };
  const result = await publishWatchdogReport('o', 'r', 'tok', 'body v1', { fetchImpl });
  assert.equal(result.action, 'created');
  assert.ok(calls.create[0].labels.includes('tso-watchdog'));
});

test('publishWatchdogReport updates the same pinned issue in place, never creating a second one', async () => {
  const existing = { number: 7, html_url: 'https://github.com/fake/fake/issues/7', state: 'open', title: 'TSO Scheduled-Job Watchdog' };
  const calls = { create: [], update: [] };
  const fetchImpl = async (url, opts = {}) => {
    if (!opts.method) return { ok: true, json: async () => [existing] };
    if (opts.method === 'POST') { calls.create.push(opts); return { ok: true, json: async () => ({}) }; }
    calls.update.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({}) };
  };
  const result = await publishWatchdogReport('o', 'r', 'tok', 'body v2', { fetchImpl });
  assert.equal(result.action, 'updated');
  assert.equal(calls.create.length, 0);
  assert.ok(calls.update[0].url.endsWith('/issues/7'));
});

test('publishWatchdogReport reopens the pinned issue if a human closed it', async () => {
  const existing = { number: 9, html_url: 'https://github.com/fake/fake/issues/9', state: 'closed', title: 'TSO Scheduled-Job Watchdog' };
  const calls = { update: [] };
  const fetchImpl = async (url, opts = {}) => {
    if (!opts.method) return { ok: true, json: async () => [existing] };
    calls.update.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({}) };
  };
  const result = await publishWatchdogReport('o', 'r', 'tok', 'body v3', { fetchImpl });
  assert.equal(result.action, 'reopened');
  assert.equal(calls.update[0].state, 'open');
});

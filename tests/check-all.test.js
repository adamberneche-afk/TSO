// Tests for tools/check-all.js (`npm run check`): it covers every pull-request
// step CI has, and reports failures and skips honestly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { CI_ONLY, SLOW, SHARED_LANE, planWorkflow, planAll, prepare, runAll } = require('../tools/check-all.js');

const WORKFLOWS = path.join(__dirname, '..', '.github', 'workflows');
const workflow = (steps, extra = '') =>
  `on:\n  pull_request:\njobs:\n  a:\n${extra}    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v7\n${steps}`;

test('every pull-request step in CI is run here, or says why not', () => {
  const plan = planAll(); // throws on a step it can neither run nor explain
  assert.ok(plan.length > 40);
  for (const step of plan) assert.ok(step.run || step.ciOnly, step.key);
});

test('a step added to CI is picked up, and one that uses an action must be explained', () => {
  const plan = planWorkflow('x.yml', workflow('      - name: New check\n        run: node new.js\n'));
  assert.deepEqual(plan.map((s) => [s.key, s.run]), [['x.yml: New check', 'node new.js']]);
  assert.throws(() => planWorkflow('x.yml', workflow('      - uses: some/action@v1\n')), /add it to CI_ONLY/);
  assert.throws(() => planWorkflow('x.yml', workflow('      - run: "true"\n', '    if: something()\n')), /has a condition/);
});

test('CI_ONLY and the file lists name nothing that is gone', () => {
  const keys = new Set(planAll().map((s) => s.key));
  assert.deepEqual(Object.keys(CI_ONLY).filter((k) => !keys.has(k)), []);
  const files = fs.readdirSync(WORKFLOWS);
  assert.deepEqual([...SLOW, ...Object.keys(SHARED_LANE)].filter((f) => !files.includes(f)), []);
});

test('a step runs in the folder CI runs it in', () => {
  const steps = planAll();
  assert.equal(steps.find((s) => s.key === 'frontend-ci.yml: Test').cwd, 'tais_frontend');
  assert.equal(steps.find((s) => s.key === 'build-all-packages.yml: Generate Prisma client for registry').cwd, 'packages/registry');
});

test('env is filled in, and a step with no database is skipped rather than pointed at one', () => {
  const step = (env, run = 'true') => ({ key: 'x.yml: s', file: 'x.yml', cwd: '.', run, env });
  const options = { values: { 'github.event.pull_request.title': 'T' }, hasCommand: () => true };
  assert.deepEqual(prepare(step({ A: 1, T: '${{ github.event.pull_request.title }}' }), options).env, { A: '1', T: 'T' });
  assert.match(prepare(step({ DATABASE_URL: 'postgresql://ci' }), options).skip, /CHECK_DATABASE_URL/);
  assert.equal(prepare(step({ TEST_DATABASE_URL: 'postgresql://ci' }), { ...options, databaseUrl: 'mine' }).env.TEST_DATABASE_URL, 'mine');
  assert.throws(() => prepare(step({ K: '${{ secrets.K }}' }), options), /no value for/);
  assert.throws(() => prepare(step({}, 'echo ${{ inputs.x }}'), options), /belongs in env/);
});

test('failures and skips are reported, and nothing stops the rest', async () => {
  const lines = [];
  const step = (key, run, more) => ({ key, file: 'x.yml', cwd: '.', env: {}, run, ...more });
  const code = await runAll(
    [step('first', 'echo why it broke; false; echo not reached'), step('absent', '', { skip: 'not installed' }), step('last', 'true')],
    { log: (l) => lines.push(l) }
  );
  const out = lines.join('\n');
  assert.equal(code, 1);
  assert.match(out, /-- first failed --\nwhy it broke\n\n1 check\(s\) failed/);
  assert.match(out, /SKIPPED {2}absent: not installed/);
  assert.match(out, /ok {7}last/);

  lines.length = 0;
  assert.equal(await runAll([step('a', 'true'), step('b', '', { skip: 'x' })], { log: (l) => lines.push(l) }), 0);
  assert.match(lines.join('\n'), /Nothing failed, but 1 step\(s\) were skipped/);
});

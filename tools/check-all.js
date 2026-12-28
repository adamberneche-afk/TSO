'use strict';
// `npm run check`: runs what CI runs on a pull request, from one command.
// `npm run check:fast` leaves out the package builds and tests.
//
// It reads the commands out of .github/workflows/ and runs those, so there is
// no second list to keep in step: a `run:` step added to CI is run here too.
// What can't run here is named in CI_ONLY with the reason. A step that uses an
// action and isn't in that list is an error (tests/check-all.test.js).
//
// Every step runs even when another fails; exit 1 if any failed. A skipped
// step is printed with why and never counted as passed. CI remains the gate.
//
// Before the first run: `npm ci`, then `npm ci` in tais_frontend.
// The steps that need Postgres run only when CHECK_DATABASE_URL is set. Point
// it at a throwaway database: the tests write to it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const YAML = require('yaml');

const ROOT = path.join(__dirname, '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');

const SETUP = 'setup; run npm ci yourself';
const CI_ONLY = {
  'test.yml: Install dependencies': SETUP,
  'test.yml: Install tais_frontend dependencies': SETUP,
  'build-all-packages.yml: Install workspace dependencies': SETUP,
  'frontend-ci.yml: Install dependencies': SETUP,
  'test.yml: Upload coverage to Codecov': 'uploads a report',
  'rcrt-check.yml: Cache cargo registry and build artifacts': 'speeds up CI only',
  'repo-checks.yml: Run the registry build the way Render does': 'reinstalls packages/registry outside the workspace, which would change your node_modules',
  'codeql.yml: Initialize CodeQL': 'CodeQL runs on GitHub',
  'codeql.yml: Run manual build steps': 'unused CodeQL template step',
  'codeql.yml: Perform CodeQL Analysis': 'CodeQL runs on GitHub',
  'doc-link-check.yml: Read exclude paths from the floor config': 'setup for the link check',
  'doc-link-check.yml: Check for broken relative links in Markdown': 'needs lychee, which CI downloads',
};
// `npm run check:fast` leaves these out.
const SLOW = ['test.yml', 'build-all-packages.yml', 'frontend-ci.yml', 'rcrt-check.yml'];
// These two build into the same dist folders, so they never run side by side.
const SHARED_LANE = { 'test.yml': 'packages', 'build-all-packages.yml': 'packages' };
const NEEDS = { 'rcrt-check.yml': 'cargo', 'doc-placeholder-check.yml': 'jq' };

const isSetup = (step) => /^(actions\/(checkout|setup-)|dtolnay\/rust-toolchain)/.test(step.uses || '');

// The pull-request steps of one workflow file. Throws on a step it can neither
// run nor find in CI_ONLY.
function planWorkflow(file, text, ciOnly = CI_ONLY) {
  const workflow = YAML.parse(text);
  if (!workflow.on || !Object.prototype.hasOwnProperty.call(workflow.on, 'pull_request')) return [];
  const plan = [];
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (job.if && job.if !== "github.event_name == 'pull_request'") {
      if (job.if === "github.event_name == 'workflow_dispatch'") continue;
      throw new Error(`${file}: job "${jobName}" has a condition check-all.js doesn't know: ${job.if}`);
    }
    for (const step of job.steps) {
      if (isSetup(step)) continue;
      const key = `${file}: ${step.name || step.uses || step.run}`;
      const defaults = (job.defaults && job.defaults.run) || (workflow.defaults && workflow.defaults.run) || {};
      const entry = { key, file, job: jobName };
      if (ciOnly[key]) entry.ciOnly = ciOnly[key];
      else if (!step.run) throw new Error(`${key} uses an action, so it can't run here: add it to CI_ONLY in tools/check-all.js with the reason`);
      else {
        entry.run = step.run;
        entry.cwd = step['working-directory'] || defaults['working-directory'] || '.';
        entry.env = { ...workflow.env, ...job.env, ...step.env };
      }
      plan.push(entry);
    }
  }
  return plan;
}

function planAll(dir = WORKFLOWS_DIR) {
  return fs
    .readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .flatMap((f) => planWorkflow(f, fs.readFileSync(path.join(dir, f), 'utf8')));
}

const has = (cmd) => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;
const git = (...args) => {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
};

// What a pull request would supply. Compares commits, as CI does: uncommitted
// files are not seen by docs-check.
function pullRequestValues() {
  return {
    'github.event.pull_request.base.sha': git('merge-base', 'origin/main', 'HEAD'),
    'github.event.pull_request.head.sha': git('rev-parse', 'HEAD'),
    'github.event.pull_request.title': '',
    'github.event.pull_request.body': '',
  };
}

// Fills in a step's env, or says why it can't run here.
function prepare(step, { values, databaseUrl, hasCommand = has }) {
  if (step.ciOnly) return { ...step, skip: `CI only: ${step.ciOnly}` };
  if (NEEDS[step.file] && !hasCommand(NEEDS[step.file])) return { ...step, skip: `${NEEDS[step.file]} is not installed` };
  if (/\$\{\{/.test(step.run)) throw new Error(`${step.key}: a \${{ }} inside run: belongs in env:`);
  const env = {};
  for (const [name, raw] of Object.entries(step.env)) {
    if (/DATABASE_URL$/.test(name)) {
      if (!databaseUrl) return { ...step, skip: 'needs Postgres; set CHECK_DATABASE_URL to a throwaway database' };
      env[name] = databaseUrl;
      continue;
    }
    const expression = /^\$\{\{\s*(.+?)\s*\}\}$/.exec(String(raw));
    if (!expression) {
      env[name] = String(raw);
      continue;
    }
    if (!(expression[1] in values)) throw new Error(`${step.key}: check-all.js has no value for ${raw}`);
    env[name] = values[expression[1]];
    if (name === 'BASE_SHA' && !env[name]) return { ...step, skip: 'no origin/main to compare with; run git fetch origin main' };
  }
  return { ...step, env };
}

function runStep(step) {
  if (step.skip) return Promise.resolve({ ...step, state: 'skipped' });
  return new Promise((done) => {
    let out = '';
    // The flags GitHub runs a step with: stop at the first failing line.
    const child = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
      cwd: path.join(ROOT, step.cwd),
      env: { ...process.env, CI: 'true', ...step.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => done({ ...step, state: 'failed', out: e.message }));
    child.on('close', (code) => done({ ...step, state: code === 0 ? 'ok' : 'failed', out }));
  });
}

// Steps of one lane run in order; lanes run side by side.
async function runAll(steps, { log = console.log, lanes = Math.min(os.availableParallelism(), 4) } = {}) {
  const queues = new Map();
  for (const step of steps) {
    const lane = SHARED_LANE[step.file] || step.file;
    queues.set(lane, [...(queues.get(lane) || []), step]);
  }
  const pending = [...queues.values()];
  const results = [];
  await Promise.all(
    Array.from({ length: Math.max(1, lanes) }, async () => {
      while (pending.length) {
        for (const step of pending.shift()) {
          const r = await runStep(step);
          results.push(r);
          log(r.state === 'skipped' ? `SKIPPED  ${r.key}: ${r.skip}` : `${r.state === 'ok' ? 'ok      ' : 'FAIL    '} ${r.key}`);
        }
      }
    })
  );
  const failed = results.filter((r) => r.state === 'failed');
  const skipped = results.filter((r) => r.state === 'skipped').length;
  for (const r of failed) {
    log(`\n-- ${r.key} failed --`);
    log(r.out.trim().split('\n').slice(-40).join('\n'));
  }
  log(failed.length ? `\n${failed.length} check(s) failed.` : `\nNothing failed${skipped ? `, but ${skipped} step(s) were skipped (listed above)` : ''}.`);
  return failed.length ? 1 : 0;
}

async function main() {
  if (!has('bash')) throw new Error('bash is needed: the checks are written as bash in the workflows (on Windows, use Git Bash)');
  const fast = process.argv.includes('--fast');
  const context = { values: pullRequestValues(), databaseUrl: process.env.CHECK_DATABASE_URL };
  const steps = planAll().filter((s) => !fast || !SLOW.includes(s.file)).map((s) => prepare(s, context));
  process.exitCode = await runAll(steps);
  if (fast) console.log('Fast run: the package builds and tests were left out.');
}

if (require.main === module) {
  main().catch((err) => {
    console.error('check-all failed:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { CI_ONLY, SLOW, SHARED_LANE, planWorkflow, planAll, prepare, runAll };

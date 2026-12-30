#!/usr/bin/env node
// =============================================================================
// watchdog — scheduled-job watchdog for this repo.
//
// health-report.yml, issue-export.yml, weekly-insights.yml, and codeql.yml
// all run on a schedule with nothing checking whether any of those runs
// actually succeeded, or whether the workflow file itself is even valid —
// the second, more dangerous failure mode: an unparseable workflow file
// produces no run at all, not even a failing one, so there's no red X to
// eventually notice. This repo already lived that exact incident once: a
// single commit ("github token usage added") broke the indentation of
// test.yml, health-report.yml, deploy.yml, and rcrt-release.yml at the same
// time, and all four sat silently invalid for months before anyone noticed.
// Ported from the same watchdog already running in this account's KOS,
// Argoloth, and Mothership repos.
//
// Two checks, one pinned issue (updated in place on every run, never a
// fresh issue each time):
//   1. actionlint against every .github/workflows/*.yml file — catches
//      both plain YAML errors and GitHub-Actions-expression-context
//      errors a generic YAML parser would miss.
//   2. For every workflow file with an `on.schedule` trigger: is it switched
//      on, did its last scheduled run succeed, and is that run as recent as
//      the file's own schedule says (plus two days, since GitHub starts them
//      late)? The rules for the last two are in schedule-rules.js, a copy of
//      Mothership's.
//
// No dependencies beyond Node's own built-ins + global fetch (Node 20+) —
// this repo's root package.json carries none for GitHub API access, so
// calls go through plain fetch rather than a client library (matching
// KOS's/Argoloth's tools/watchdog/check.js; Mothership's own equivalent
// uses @octokit/rest only because that's already a Mothership dependency).
//
// Usage:
//   node tools/watchdog/check.js            human-readable report
//   node tools/watchdog/check.js --json     machine-readable report
// Exit code is 1 if any finding exists, 0 otherwise. In CI, also publishes
// a pinned "TSO Scheduled-Job Watchdog" issue (needs GITHUB_TOKEN,
// GITHUB_REPOSITORY — both auto-provided by GitHub Actions).
// =============================================================================

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasScheduleTrigger_: hasScheduleTrigger, judgeScheduledWorkflow_: judgeScheduledWorkflow } = require('./schedule-rules.js');

const WORKFLOWS_DIR = path.join(__dirname, '..', '..', '.github', 'workflows');
const WATCHDOG_ISSUE_LABEL = 'tso-watchdog';
const WATCHDOG_ISSUE_TITLE = 'TSO Scheduled-Job Watchdog';
const GITHUB_API = 'https://api.github.com';

function listWorkflowFiles(dir = WORKFLOWS_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
}

// Runs actionlint against every workflow file in one pass. Returns a map of
// filename -> array of finding strings (empty array = clean). `execFn` is
// injectable so tests don't need the real actionlint binary on the test
// runner's PATH — the CI workflow that actually runs this installs it.
function runActionlint(dir = WORKFLOWS_DIR, { actionlintBin = 'actionlint', execFn = execFileSync } = {}) {
  const results = {};
  for (const f of listWorkflowFiles(dir)) results[f] = [];
  try {
    execFn(actionlintBin, [], { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return results; // exit 0 — every file clean
  } catch (e) {
    // A failure to even spawn actionlint (binary missing from PATH, no
    // exec permission, etc) has no stdout/stderr in actionlint's own
    // "file:line: message" shape - treating that silence as "every file
    // is clean" would be a false negative exactly as dangerous as the
    // invalid-workflow-file gap this tool exists to catch. Surface it as
    // a finding on every file instead of swallowing it.
    if (e.code === 'ENOENT' || (!e.stdout && !e.stderr)) {
      const reason = `could not run actionlint (${e.code || e.message}) - is it installed and on PATH?`;
      for (const f of Object.keys(results)) results[f].push(reason);
      return results;
    }
    const output = `${e.stdout || ''}${e.stderr || ''}`;
    let named = 0;
    for (const line of output.split('\n')) {
      const m = line.match(/^\.github\/workflows\/([^:]+):/);
      if (m && results[m[1]] !== undefined) { results[m[1]].push(line.trim()); named++; }
    }
    // It failed without naming a file (a crash, a bad config), so nothing
    // was checked.
    if (!named) {
      const reason = `actionlint failed without naming a file: ${output.trim().split('\n')[0]}`;
      for (const f of Object.keys(results)) results[f].push(reason);
    }
    return results;
  }
}

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

// `fetchImpl` and `now` are injectable, so tests never make a real network
// call or depend on the clock.
async function checkScheduledWorkflowRuns(owner, repo, token, { dir = WORKFLOWS_DIR, fetchImpl = fetch, now = new Date() } = {}) {
  const getJson = async (url) => {
    const res = await fetchImpl(`${GITHUB_API}/repos/${owner}/${repo}/${url}`, { headers: githubHeaders(token) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const findings = [];
  for (const f of listWorkflowFiles(dir)) {
    const content = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!hasScheduleTrigger(content)) continue;
    try {
      // Switched off, by GitHub after 60 quiet days or by a person: it won't
      // fire again, whatever its last run says.
      const { state } = await getJson(`actions/workflows/${f}`);
      if (state !== 'active') {
        findings.push({ file: f, issue: `workflow is not active (state: '${state}') -- it will never fire on schedule until re-enabled` });
        continue;
      }
      const run = (await getJson(`actions/workflows/${f}/runs?event=schedule&per_page=1`)).workflow_runs[0] || null;
      let verdict = judgeScheduledWorkflow(content, run, now);
      if (verdict.state === 'stopped') {
        const [commit] = await getJson(`commits?path=.github/workflows/${f}&per_page=1`);
        verdict = judgeScheduledWorkflow(content, run, now, { changedAt: commit && commit.commit.committer.date });
      }
      if (verdict.state === 'failed' || verdict.state === 'stopped') findings.push({ file: f, issue: verdict.text });
    } catch (e) {
      findings.push({ file: f, issue: `could not check run history: ${e.message}` });
    }
  }
  return findings;
}

function buildWatchdogReport({ yamlFindings, runFindings, checkedAt }) {
  const lines = [];
  lines.push(`_Last checked: ${checkedAt}_`, '');

  const yamlBad = Object.entries(yamlFindings).filter(([, errs]) => errs.length > 0);
  lines.push('## Workflow file validity (actionlint)');
  if (yamlBad.length === 0) {
    lines.push('✅ Every `.github/workflows/*.yml` file is valid.');
  } else {
    for (const [file, errs] of yamlBad) {
      lines.push(`- ❌ **${file}**`);
      for (const e of errs) lines.push(`  - \`${e}\``);
    }
  }
  lines.push('');

  lines.push('## Scheduled-run status');
  if (runFindings.length === 0) {
    lines.push("✅ Every scheduled workflow is running on time, and its last run succeeded.");
  } else {
    for (const f of runFindings) lines.push(`- ❌ **${f.file}** — ${f.issue}`);
  }

  return lines.join('\n');
}

async function findExistingWatchdogIssue(owner, repo, token, fetchImpl) {
  const res = await fetchImpl(
    `${GITHUB_API}/repos/${owner}/${repo}/issues?labels=${encodeURIComponent(WATCHDOG_ISSUE_LABEL)}&state=all&per_page=10`,
    { headers: githubHeaders(token) }
  );
  if (!res.ok) throw new Error(`could not list issues: HTTP ${res.status}`);
  const issues = await res.json();
  return issues.find((issue) => issue.title === WATCHDOG_ISSUE_TITLE) || null;
}

// Same update-in-place pattern the hub's own health-report.js/watchdog.js
// use — one pinned issue, reopened if a human closed it, never a fresh
// issue per run.
async function publishWatchdogReport(owner, repo, token, body, { fetchImpl = fetch } = {}) {
  const existing = await findExistingWatchdogIssue(owner, repo, token, fetchImpl);
  if (existing) {
    const wasClosed = existing.state === 'closed';
    const patch = { body };
    if (wasClosed) patch.state = 'open';
    const res = await fetchImpl(`${GITHUB_API}/repos/${owner}/${repo}/issues/${existing.number}`, {
      method: 'PATCH',
      headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    if (!res.ok) throw new Error(`could not update issue #${existing.number}: HTTP ${res.status}`);
    return { action: wasClosed ? 'reopened' : 'updated', issueUrl: existing.html_url };
  }
  const res = await fetchImpl(`${GITHUB_API}/repos/${owner}/${repo}/issues`, {
    method: 'POST',
    headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: WATCHDOG_ISSUE_TITLE, body, labels: [WATCHDOG_ISSUE_LABEL] })
  });
  if (!res.ok) throw new Error(`could not create issue: HTTP ${res.status}`);
  const created = await res.json();
  return { action: 'created', issueUrl: created.html_url };
}

async function main() {
  const asJson = process.argv.includes('--json');
  const yamlFindings = runActionlint();

  const [owner, repo] = (process.env.GITHUB_REPOSITORY || '').split('/');
  const token = process.env.GITHUB_TOKEN;

  let runFindings = [];
  let publishResult = null;
  if (owner && repo && token) {
    runFindings = await checkScheduledWorkflowRuns(owner, repo, token);
    const body = buildWatchdogReport({ yamlFindings, runFindings, checkedAt: new Date().toISOString() });
    publishResult = await publishWatchdogReport(owner, repo, token, body);
  } else {
    console.log('GITHUB_REPOSITORY/GITHUB_TOKEN not set — skipping the run-history check and issue publish (local run).');
  }

  const hasFailures = Object.values(yamlFindings).some((e) => e.length > 0) || runFindings.length > 0;

  if (asJson) {
    console.log(JSON.stringify({ yamlFindings, runFindings, publishResult }, null, 2));
  } else {
    console.log(buildWatchdogReport({ yamlFindings, runFindings, checkedAt: new Date().toISOString() }));
    if (publishResult) console.log(`\nWatchdog report ${publishResult.action}: ${publishResult.issueUrl}`);
  }

  process.exitCode = hasFailures ? 1 : 0;
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Watchdog run failed:', err);
    process.exitCode = 1;
  });
}

module.exports = {
  listWorkflowFiles,
  hasScheduleTrigger,
  runActionlint,
  checkScheduledWorkflowRuns,
  buildWatchdogReport,
  publishWatchdogReport
};

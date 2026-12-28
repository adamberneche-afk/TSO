// Portfolio standard 6: every action a workflow uses is pinned to a commit,
// with its version in a comment. A tag can be moved to other code, a commit
// can't, and some of these jobs run next to real credentials. Dependabot
// proposes the updates and keeps the comment in step.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const GITHUB_DIR = path.join(__dirname, '..', '.github');
const WORKFLOWS = path.join(GITHUB_DIR, 'workflows');

// The owner has asked for this file to be left alone until the hub's poll
// replaces it and it is deleted (HANDOFF.md). It runs only when dispatched.
const EXEMPT = ['call-hub.yml'];

const files = fs
  .readdirSync(WORKFLOWS)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((name) => ({ name, text: fs.readFileSync(path.join(WORKFLOWS, name), 'utf8') }));

// dtolnay/rust-toolchain has branches, not versions: `stable` is its name.
function findUnpinned(file, text) {
  return text.split('\n').flatMap((line, i) => {
    const m = /^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/.exec(line);
    if (!m || m[1].startsWith('./')) return [];
    return /@[0-9a-f]{40}$/.test(m[1]) && /^\s+#\s*(v\d|stable\b)/.test(m[2]) ? [] : [`${file}:${i + 1} ${line.trim()}`];
  });
}

test('the check tells a pin from a tag', () => {
  const sha = 'a'.repeat(40);
  assert.equal(findUnpinned('x', '      - uses: actions/checkout@v7').length, 1);
  assert.equal(findUnpinned('x', `      - uses: actions/checkout@${sha}`).length, 1, 'no version comment');
  assert.equal(findUnpinned('x', `        uses: actions/checkout@${sha} # v7.0.1`).length, 0);
  assert.equal(findUnpinned('x', '      - uses: ./local\n    #   uses: a/b@v1').length, 0);
});

test('every action is pinned to a commit with its version', () => {
  assert.deepEqual(files.filter((f) => !EXEMPT.includes(f.name)).flatMap((f) => findUnpinned(f.name, f.text)), []);
});

test('the exemption goes when the file does', () => {
  assert.deepEqual(EXEMPT.filter((f) => !files.some((x) => x.name === f)), []);
});

test('Dependabot proposes the updates', () => {
  assert.match(fs.readFileSync(path.join(GITHUB_DIR, 'dependabot.yml'), 'utf8'), /package-ecosystem:\s*["']?github-actions/);
});

test('actionlint is the same pinned version in both places, and a failed download fails the step', () => {
  const lines = files.flatMap((f) => f.text.split('\n').filter((l) => l.includes('download-actionlint.bash')));
  assert.ok(lines.length >= 2);
  const versions = lines.map((l) => {
    const m = /curl -sSfL \S+\/actionlint\/v(\d+\.\d+\.\d+)\/scripts\/download-actionlint\.bash\) (\d+\.\d+\.\d+)\s*$/.exec(l);
    return m && m[1] === m[2] ? m[1] : `not pinned: ${l.trim()}`;
  });
  assert.equal(new Set(versions).size, 1, versions.join('\n'));
  assert.match(versions[0], /^\d/);
});

// The hub commits ai_decision_log.json to main several times a day. Without
// this each one ran the full suite.
test('a push that only changes the hub\'s log runs no CI', () => {
  const YAML = require('yaml');
  for (const { name, text } of files) {
    const on = YAML.parse(text).on;
    if (!on || !on.push || !on.push.branches) continue;
    if (on.push.paths) continue; // already limited to its own files
    assert.ok((on.push['paths-ignore'] || []).includes('ai_decision_log.json'), name);
  }
});

// Portfolio standard 3: an exception to "no job stays red" has an owner and an
// end date, covers one known failure, and stops working on that date.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadExceptions, findException } = require('../tools/job-exceptions.js');
const { unexcusedFailures } = require('../tools/deploy-drift/check.js');
const { SERVICES } = require('../tools/deploy-drift/services.js');
const headerDrift = require('../tools/header-drift/check.js');

const ENTRY = { job: 'j', subject: 's', owner: 'o', until: '2027-01-31', reason: 'r' };
const text = (entry) => JSON.stringify({ exceptions: [entry] });

test('the committed list is complete and names real things', () => {
  for (const e of loadExceptions()) {
    assert.ok(['deploy-drift', 'header-drift'].includes(e.job), e.job);
    assert.ok(SERVICES[e.subject.split(' ')[0]], e.subject);
  }
});

test('an entry with no owner, end date or reason is refused', () => {
  for (const field of Object.keys(ENTRY)) {
    assert.throws(() => loadExceptions(text({ ...ENTRY, [field]: undefined })), new RegExp(`no "${field}"`));
  }
  assert.throws(() => loadExceptions(text({ ...ENTRY, until: 'soon' })), /YYYY-MM-DD/);
});

test('it covers one subject, through its last day and no longer', () => {
  const exceptions = [ENTRY];
  const on = (iso) => ({ exceptions, now: new Date(iso) });
  assert.equal(findException('j', 's', on('2027-01-31T23:59:59Z')), ENTRY);
  assert.equal(findException('j', 's', on('2027-02-01T00:00:00Z')), null);
  assert.equal(findException('j', 'other', on('2027-01-01T00:00:00Z')), null);
  assert.equal(findException('other', 's', on('2027-01-01T00:00:00Z')), null);
});

test('deploy-drift: known drift is excused, an unreachable service is not', () => {
  const find = (job, subject) => (subject === 'known' ? ENTRY : null);
  const results = [
    { serviceName: 'known', status: 'drift' },
    { serviceName: 'known', status: 'unreachable' },
    { serviceName: 'new', status: 'drift' },
    { serviceName: 'ok', status: 'match' },
  ];
  assert.deepEqual(unexcusedFailures(results, find), [results[1], results[2]]);
});

test('header-drift: a known difference is excused and still shown, anything else is red', () => {
  const result = (status) => ({ service: 'x', declaredPath: '/a', header: 'H', status, detail: 'd' });
  const find = (job, subject) => (subject === 'x /a H' ? ENTRY : null);
  const run = (status, f) => headerDrift.summarize([result(status)], { declaredCount: 1, find: f });
  assert.equal(run('mismatch', find).healthy, true);
  assert.equal(run('mismatch', () => null).healthy, false);
  assert.equal(run('unreachable', find).healthy, false);
});

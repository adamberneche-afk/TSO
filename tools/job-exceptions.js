'use strict';
// Written exceptions for scheduled jobs (portfolio standard 3): a known failure
// may stop turning a job red until a date, and only with an owner. The list is
// .github/job-exceptions.json.

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '.github', 'job-exceptions.json');

// Throws on an incomplete entry: one with no owner or end date would be a
// permanent mute.
function loadExceptions(text = fs.readFileSync(FILE, 'utf8')) {
  const { exceptions } = JSON.parse(text);
  for (const e of exceptions) {
    for (const field of ['job', 'subject', 'owner', 'until', 'reason']) {
      if (!e[field]) throw new Error(`job-exceptions.json: an entry has no "${field}": ${JSON.stringify(e)}`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.until) || Number.isNaN(Date.parse(e.until))) {
      throw new Error(`job-exceptions.json: "until" must be YYYY-MM-DD, not "${e.until}"`);
    }
  }
  return exceptions;
}

// The exception covering this failure today, or null. `until` is its last day (UTC).
function findException(job, subject, { exceptions = loadExceptions(), now = new Date() } = {}) {
  const today = now.toISOString().slice(0, 10);
  return exceptions.find((e) => e.job === job && e.subject === subject && today <= e.until) || null;
}

module.exports = { loadExceptions, findException };

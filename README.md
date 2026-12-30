# TAIS (TSO)

**Status, 2026-12-28:** not live. The registry's database was deleted when its free plan ran out, and both Render services are suspended. [HANDOFF.md](HANDOFF.md) says what is live and what is waiting on a decision.

## What this is for

People who use AI agents, and want two things to belong to them rather than to a vendor:

- **Their agent's settings and knowledge**, tied to a wallet they control, which other apps can use only with a permission they gave and can take back.
- **A way to judge a skill before installing it**: who wrote it, who audited it, what it asks for, and whether it has been flagged.

If a change doesn't serve one of those two, it probably doesn't belong here.

## What's in the repo

| Folder | What it is |
| --- | --- |
| `packages/registry` | The backend: skills, audits, wallet login, app permissions ([API.md](packages/registry/API.md)) |
| `tais_frontend` | The web app. Has its own `package-lock.json` |
| `packages/core`, `packages/cli` | Skill checks (provenance, audits, sandbox) and the command line that uses them |
| `packages/agent-sdk`, `rag-sdk`, `sdk`, `sdk-assistant` | For apps that connect to a user's agent |
| `packages/*-integration` | Notion, Slack and Linear |
| `crates/rcrt-standalone` | Local context service, in Rust |
| `tools/` | Repo checks and scheduled jobs, below |

## Working on it

```bash
npm ci && (cd tais_frontend && npm ci)
npm run check        # everything CI runs on a pull request that can run locally
npm run check:fast   # without the package builds and tests
```

`npm run check` takes its steps from `.github/workflows/`, so there is no second list to update. The database tests run only if `CHECK_DATABASE_URL` points at a throwaway Postgres. It needs bash (Git Bash on Windows).

This repo follows the [Portfolio Standards](https://github.com/adamberneche-afk/Mothership/blob/main/universal_lessons.md#portfolio-standards) kept in Mothership. [CLAUDE.md](CLAUDE.md) says how each is held here.

## Checks and scheduled jobs

| Workflow | Runs | What it does |
| --- | --- | --- |
| `test`, `build-all-packages`, `frontend-ci`, `rcrt-check` | pull request | Build, lint and test everything |
| `repo-checks` | pull request | Lints the workflows, runs the registry build exactly as Render does, and asks for docs with new capability files (`[skip-docs-check]` in the PR title or body skips that one) |
| `coverage-gaps`, `doc-currency`, `doc-link-check`, `doc-placeholder-check`, `secrets-doctor`, `codeql` | pull request | The rest of the portfolio's CI floor |
| `deploy-drift` | hourly | Is the live version the one on `main`? |
| `header-drift` | daily | Does the live site send the headers `render.yaml` declares? |
| `watchdog` | weekly | Are the scheduled jobs running on time and passing? `tools/watchdog/schedule-rules.js` is a copy of Mothership's: change it there |
| `health-report`, `issue-export` | daily, weekly | Issue reports |
| `db-health`, `db-backup`, `weekly-insights` | **paused** | Need a database. `tests/database-jobs.test.js` fails until they are back on once one is recorded |

A job may pass over a known failure only through `.github/job-exceptions.json`, where each entry has an owner and an end date. After that date the job is red again.

# Working in this repo

- What it is for, and the folder map: [README.md](README.md). What is live and what is next: the first section of [HANDOFF.md](HANDOFF.md).
- Run `npm run check` before pushing.
- This repo is public. No secrets, connection strings or unfixed security details in code, docs, issues or artifacts.

## Portfolio Standards

The standards live in Mothership's [universal_lessons.md](https://github.com/adamberneche-afk/Mothership/blob/main/universal_lessons.md#portfolio-standards); read them there. How each is held here:

1. **Check the caller.** Take the wallet from the verified login (`authMiddleware`, or `requireLoginOrAppToken` in `routes/oauth.ts`), never from the request alone. `caller-checks.e2e.test.ts` covers the wallet routes; add a new one there.
2. **A failed check is an error.** An unreachable chain or database gives a 503 (`NFTCheckError`, `authUnavailable`), not "no NFT" or "logged out". For files, only `isNotFound` in `packages/core` means "nothing saved yet".
3. **No job stays red.** Fix it, remove it, or add a dated entry to `.github/job-exceptions.json`.
4. **Automation ignores its own output.** The hub commits `ai_decision_log.json` to `main` several times a day; push triggers skip it.
5. **Merged is not live.** `deploy-drift` compares the two. Say something is live only from its result.
6. **Pinned actions.** `tests/workflow-pins.test.js`. Leave `call-hub.yml` alone (HANDOFF.md says why).
7. **One command.** `npm run check` reads the workflows. A step that uses an action needs an entry in `CI_ONLY` in `tools/check-all.js`.

`scripts/secrets-doctor.mjs`, `doc-link-check.yml` and `doc-placeholder-check.yml` are copies of Mothership's: change them there.

# B2 background job cards

Worktree: `/home/mark/.herdr/worktrees/pi-subagents-card`, branch `proto/card-protocol`.
B1 is a read-only reference at `/home/mark/.herdr/worktrees/ovis-card`, commit `3d893142`.

## Implementation

`job-cards.ts` publishes bounded plain-text lifecycle cards for the first 32 distinct background job IDs per session. `index.ts` connects dispatch, completion, failure, cancellation, restoration and session transitions to those cards. Actions require the current PID, session, card namespace, known job and advertised action. The B1 bridge validates action revisions. Terminal cards have no controls. Restored running jobs become interrupted rather than regaining ownership.

Closeout preserves the worker's fixes: suspend card publication before cancelling old tree jobs, and avoid publishing a duplicate cancelling transition when the package cancellation path already emitted one. `tests/card-lifecycle.test.mjs` exercises actual package setup failure, command cancellation and tree switching. Existing tests remain unchanged.

The three files in `scripts/` provide focused type checking and reproducible isolated browser QA. No production server, installed extension or global configuration was modified.

## Verified evidence

The preserved `browser-results.json` reports success on installed Pi 1.5.0 with real Herdr discovery, an isolated Ovis HTTP server and the locally bundled B1 bridge. Chromium 156 exercised desktop 1440x1000 and phone 390x844 layouts. One actual child process completed after release; a second received SIGTERM after the Ovis card button was clicked. Cards reached done and aborted, with no terminal actions. Reload reconstructed terminal cards; a new session returned no previous cards. Replaying the pre-cancellation revision returned HTTP 409. No browser page errors were recorded.

These were deterministic local child processes, not provider-backed agents. The fixture seeds a conversation and suppresses automatic follow-up model turns. The browser result records the then-current HEAD `92411d5`; it exercised the worker changes later included in this closeout. Screenshots, browser log, discovery, process data, terminal capture and command transcript remain under this directory. Browser QA was inspected, not rerun at closeout. The log's initial socket retries and Node PTY fallback were startup diagnostics, not failed browser assertions.

## Closeout checks

- `env -u PI_SUBAGENT_CHILD node --test tests/*.test.mjs`: 36 passed, 0 failed, skipped or cancelled. Evidence: `closeout-tests.log`.
- `TYPESCRIPT_DIR=/home/mark/.local/lib/node_modules/intelephense/node_modules/typescript node scripts/check-card-types.mjs`: exit 0, focused card module strict type check. Evidence: `closeout-types.log`, empty because the compiler emitted no diagnostics.
- `node --check` on `scripts/check-card-types.mjs`, `scripts/pi-card-browser-qa.mjs` and `scripts/pi-card-fixture.ts`: all passed. Evidence: `closeout-syntax.log`.
- Full entrypoint type check: exit 2 with six known baseline errors. A fresh archive of `1aad421` produced the same six diagnostic codes at the same source lines and columns. Evidence: `closeout-full-typecheck.log`, `closeout-baseline-typecheck.log` and `closeout-type-comparison.log`. An initial textual comparison against the older preserved log failed because temporary paths, inferred property order and union order differed. This is not a clean full TypeScript build and is not claimed as one.

The requested pipeline skill file is absent at `/home/mark/.agents/skills/subagent-tdd-pipeline/SKILL.md`. The task explicitly assigns closeout checks to this implementor. No test was weakened, deleted or skipped. These results are local candidate evidence, not independent reviewer approval. Installation and broader integration browser validation remain outside this closeout.

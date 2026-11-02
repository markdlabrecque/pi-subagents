# Prototype integration handoff

## Revisions and isolation

Both repositories use their existing throwaway `prototype-subagent-ui` branches. The branch was not checked out elsewhere in either repository before its integration worktree was created. Each new worktree was clean at its expected baseline before merging. All edits were serialized; no other writer or delegated agent was used.

- B2 closeout: `/home/mark/.herdr/worktrees/pi-subagents-card`, `proto/card-protocol`, commit `0c81cd3b8cb490af0704ddf87026bebb32c18133`. Expected worker edits, scripts, lifecycle tests and all substantive evidence were preserved. Its final report is `evidence/pi-card/implementation-report.md`. Clean after commit.
- Pi integration: `/home/mark/.herdr/worktrees/pi-subagents-integration`, baseline `1aad421906905b4d301feaf380448ebe5f9cecf2`. Merge `1e8187b` incorporates `proto/pane-dashboard` at `e4e0edf`. Merge `d274d0b567b9ac0e746aef7c9d5dd812ac5dfea7` incorporates completed B2 and the coexistence regression test. The subsequent documentation-only commit containing this report is the final branch tip.
- Ovis integration: `/home/mark/.herdr/worktrees/ovis-integration`, baseline `fbb97b62244756a1ff58cd2dc02624b377898f39`. Merge `9df308fb57b32e35fa5853467f780dfdd970cf6b` incorporates `proto/card-protocol` at `3d893142f1ab2c669e9aaf8e1e07befec5d387a0`. Its tracked tree exactly matches B1's validated tree. No conflict or source edit was needed. Clean after merge and checks.

No main/develop branch, primary checkout, installed extension/configuration, live server, credential store or production host was modified. No push, global installation or application installation was performed. The parent's next stage owns installation. Ovis lacked a configured committer email in this new path; its merge command used the same Mark Labrecque noreply identity as B1 via command-local `git -c`, without changing any Git configuration.

## Merge resolution

Only Pi `index.ts` conflicted. The resolution retains both imports, dashboard persistence and heartbeat polling, card publication/restoration, tree isolation, shared cancellation and asynchronous shutdown. The same completion promise publishes card outcomes, finishes dashboard rows, stops unused polling, and sends one follow-up with the dashboard hint. Obsolete card epochs suppress late follow-ups into another branch. Card cancellation and dashboard polling both call `cancelBackground`, so they share the abort controller and terminal outcome.

Two compatibility guards preserve the pre-existing tests without changing them: dashboard startup tolerates a partial session manager without `getSessionId`; card shutdown tolerates an event-bus stub whose `on` returns no unsubscribe function. Real Pi supplies both. The first integrated suite timed out because that shutdown exception left its live fixture child running. `dashboard-first-run.log` identifies the exact error; `first-suite-timeout.log` preserves the partial suite output. After the guard, the complete suite exits normally. No test was weakened, removed, skipped or edited.

`tests/dashboard-card-integration.test.mjs` adds two real package/child-process tests. Each waits for the child-ready file, verifies matching job identity/task in a running card and persisted/rendered dashboard row, then cancels through either the card event or the dashboard request file. Both paths verify child SIGTERM, the original card ID ending aborted without actions, a terminal aborted dashboard row, a non-triggering follow-up, and rejection of terminal cancellation. Fixtures use only temporary state and deterministic local children, not model providers.

## Checks

Pi B2 closeout:

- `env -u PI_SUBAGENT_CHILD node --test tests/*.test.mjs`: 36 pass, 0 fail, skip or cancel. `../pi-card/closeout-tests.log`.
- Focused card strict types and QA script syntax: pass. `../pi-card/closeout-types.log`, `../pi-card/closeout-syntax.log`.
- Existing browser evidence inspected, not rerun. It records real Pi/Herdr/Ovis lifecycle, desktop/phone Chromium, reload/session isolation and stale replay HTTP 409. It explicitly uses deterministic children, not provider-backed results.

Pi merged source at `d274d0b`:

- `env -u PI_SUBAGENT_CHILD node --test tests/*.test.mjs`: 49 pass, 0 fail, skip or cancel, 6.889 seconds. `tests.log`.
- `TYPESCRIPT_DIR=/home/mark/.local/lib/node_modules/intelephense/node_modules/typescript node scripts/check-card-types.mjs`: exit 0. `card-types.log`.
- Strict TypeScript check of `dashboard-state.ts` and `dashboard.ts`: exit 0. TypeScript transpile/syntax checks of both plus `index.ts`, `job-cards.ts` and the card fixture: pass. `dashboard-types-syntax.log`.
- `node --check` on all `scripts/*.mjs` and the new integration test: pass. `script-syntax.log`.
- Full entrypoint TypeScript: exit 2, the same six known baseline diagnostic file/code/column signatures as a fresh `1aad421` archive. `full-types.log`, `type-baseline-comparison.log`. Closeout also compared original source lines. This is not a clean full TypeScript build.
- `git diff --check`: pass before both source commits.

Ovis merge at `9df308fb`:

- `bun install --frozen-lockfile`: exit 0, worktree-local dependencies only. `node_modules/.cache/integration/install.log` under the Ovis integration worktree.
- `CHECK_REPORT="$PWD/node_modules/.cache/integration/fast-report.json" bun run check fast`: success, exit 0, 88.959 seconds. Workflow syntax, generated types/themes, typecheck, build and unit suite passed. Unit total 10,519 pass, 0 fail, 41 existing skips across 658 files. The report verifies unchanged clean source and identifies the merge SHA. Logs and the built `dist/` remain local and ignored.
- `bun test shared/pi-card.test.ts server/pi-card.test.ts server/pi-card-actions.test.ts server/pi-card-http.test.ts integrations/pi-ask.test.ts scripts/conventions.test.ts src/components/PromptCard.test.ts src/components/PromptCard.test.tsx src/lib/api.test.ts server/dialogs/pi-ask-user-route.test.ts`: 89 pass, 0 fail, 499 assertions across 10 files. `node_modules/.cache/integration/focused.log` under the Ovis worktree.
- `git diff --quiet 3d893142 HEAD`: exit 0, unchanged B1 tracked tree after the merge.

Not run on the combined candidate: fresh combined browser QA, full Ovis integration/browser lanes, Native Windows install, macOS/iOS or physical-phone checks, provider-backed subagents, remote-PC forwarding, or installation. The preserved prototype browser evidence is not a claim that the merged pair received new end-to-end browser validation. These are local green cheap checks, not independent reviewer or authoritative final-gate approval.

## Installation considerations for the parent

- Install/link only from these integration worktrees/branches, not the live source checkouts or prototype worker branches. Nothing was pushed, so a remote branch still points at its old baseline until the parent deliberately publishes it.
- The Pi extension needs its sibling `job-cards.ts` and `dashboard-state.ts`; the plugin additionally runs `dashboard.ts`. Node 22.18+ or 24+ is required for the terminal dashboard's direct TypeScript execution. This run used Node v24.20.0 and Bun 1.4.3.
- Load the Ovis integration from the Ovis integration source before the subagent emitter and let its session-start handler finish. Bundling the bridge avoids unresolved relative imports. Do not load duplicate old/new copies of the subagent extension or bridge.
- Pi and its dashboard must resolve the same agent/state directory. `PI_CODING_AGENT_DIR` selects the agent directory; `PI_SUBAGENTS_STATE_DIR` overrides dashboard storage for both processes. Tasks and truncated results persist locally; ended history expires on a subsequent write after 24 hours. Stale rows remain visible and cannot be cancelled.
- `herdr-plugin.toml` defines plugin `markdlabrecque.pi-subagents`, pane entrypoint `subagents`. The dashboard is keyboard driven, with `c` then `y` cancellation, not touch-native. Card cancellation is native to Ovis Chat and reports actual outcome asynchronously.
- Cards are bounded to the first 32 distinct IDs in a session. Restored running cards become interrupted and never regain cancellation ownership. The dashboard remains available for additional jobs.
- Background jobs require a long-lived Pi session. Session shutdown cancels them. The local extension's six pre-existing full-type errors remain a known limitation, while focused changed modules and loader regressions pass.

The required pipeline skill file was absent at its configured path. The user's explicit prototype closeout/integration instructions supplied sequencing and validation. No unresolved merge or local test blocker remains.

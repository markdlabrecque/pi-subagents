# Pane dashboard prototype A

Branch `proto/pane-dashboard`, base `1aad421`. Tracer bullet `10a6aab` persisted a real background child and rendered it. Resume commit `fb9a1fe` adds the Herdr plugin, heartbeat polling, cancellation, shutdown cleanup, and dashboard hints. The subsequent evidence commit adds the Chromium runner and rejects null/future-dated cancellation payloads. No merge or push was performed.

## Delivered

- `dashboard-state.ts` merges concurrent writers under a file lock and atomic rename. Each Pi runtime owns UUID-prefixed rows. Default storage is `~/.pi/agent/subagents/state.json`; `PI_CODING_AGENT_DIR` and `PI_SUBAGENTS_STATE_DIR` support isolation. Ended history expires after 24 hours on a subsequent write.
- `index.ts` persists running/completed/failed/aborted jobs, refreshes their heartbeat, consumes only its own cancellation requests, and awaits background completion during shutdown. Started results and completion follow-ups include the dashboard-open hint.
- `dashboard.ts` displays agent, task, elapsed time, status, session, cwd, and results. It wraps narrow terminals, strips terminal control characters from model text, marks dead/missing-heartbeat owners stale, and confirms cancellation with `c`, then `y`.
- `herdr-plugin.toml` registers `markdlabrecque.pi-subagents`, pane entrypoint `subagents`, and an open action. The manifest was accepted and the pane launched by Herdr 0.9.5 in a private configuration.
- `README.md` documents use, requirements, storage, and validation.
- `scripts/pane-dashboard-fixture.mjs` runs two actual local child processes through the extension API. One emits a predetermined completion, one waits to be cancelled. These are local Pi-API/child fixtures, not provider-backed agents; no model or credential was used.
- `scripts/pane-dashboard-qa.mjs` loads unchanged Ovis from a disposable archive, uses Ovis's isolated Herdr test helper, links the plugin only under that run's private XDG config, opens its terminal, captures desktop/phone screens, and cancels the waiting child through Ovis terminal input.

## Checks and evidence

All commands below ran from `/home/mark/.herdr/worktrees/pi-subagents-pane` unless a `cd` is shown.

```sh
env -u PI_SUBAGENT_CHILD node --test tests/*.test.mjs
```

PASS, 40 tests, 0 failures, 0 skipped, including pre-existing lifecycle and stage-handoff suites. Log: `tests.log`. Coverage includes concurrent processes, cross-session ownership, live child completion, dashboard cancellation, shutdown, stale owners, malformed/symlink requests, heartbeat, state corruption, narrow rendering, and hints.

The first resume attempt used bare `node --test tests/*.test.mjs` and failed 5 tests because this implementor process inherits `PI_SUBAGENT_CHILD=1`, which intentionally disables registering the extension's delegation tools. Removing that variable for the parent test runtime restored all checks. No test was weakened or removed.

```sh
/tmp/pi-pane-qa-XBv0W8/ovis/node_modules/.bin/tsc \
  --noEmit --allowImportingTsExtensions --target esnext \
  --module esnext --moduleResolution bundler --types node \
  --typeRoots /tmp/pi-pane-qa-XBv0W8/ovis/node_modules/@types \
  dashboard-state.ts dashboard.ts
node --check scripts/pane-dashboard-fixture.mjs
node --check scripts/pane-dashboard-qa.mjs
git diff --check
```

PASS. TypeScript 7.0.2, Node v24.20.0. `typecheck.log` records the focused TypeScript success. An earlier `--module nodenext` invocation treated this package-less checkout as CommonJS and rejected top-level await/import.meta; the final command checks the modules as the ES modules Node's type-stripping runtime executes. No project-wide TypeScript configuration exists. Extension loading is covered by the real Pi loader regression test, not a claim of whole-project typechecking.

The Ovis archive/build commands were:

```sh
QA_ROOT=$(mktemp -d /tmp/pi-pane-qa-XXXXXX)
mkdir "$QA_ROOT/ovis"
git -C /home/mark/Projects/ovis archive fbb97b62 | tar -x -C "$QA_ROOT/ovis"
(cd "$QA_ROOT/ovis" && bun install --frozen-lockfile && bun run build)
OVIS_QA_DIR="$QA_ROOT/ovis" bun scripts/pane-dashboard-qa.mjs
```

PASS. Actual archive root `/tmp/pi-pane-qa-XBv0W8`, Bun 1.4.3, unchanged Ovis source `fbb97b62`. Install/build logs: `ovis-install.log`, `ovis-build.log`. The archive has independent dependencies and build outputs. Neither Ovis checkout nor B1's outputs were written or reused.

Final browser run PASS, Chromium `156.0.8078.47`, temporary loopback port `36753`, private Herdr session `pi-pane-414055`, pane `w2:p2`, isolated state root `/tmp/pi-pane-browser-TLSXiR`. `browser.log`, `browser-results.json`, and `qa-commands.json` record the browser assertions, actual job rows, CLI commands, response handles, and successful server-stop command. The script verified zero browser page errors, no horizontal page overflow at 390px, one completed reviewer, one aborted implementor, and removal of its cancellation file.

Real Ovis captures, inspected after capture:

- `desktop.png`: 1440×1000, running implementor and completed reviewer in the Herdr plugin terminal pane.
- `phone.png`: 390×844, the same live dashboard with wrapped task/results and Ovis's terminal key bar.
- `phone-confirm.png`: cancellation confirmation reached through Ovis terminal input.
- `phone-cancelled.png`: owner consumed the request, persisted `aborted`, and dashboard showed zero running jobs.

Two initial browser-runner attempts failed before final verification: the first expected a different CLI response nesting; the second looked for accessibility rows while Ovis uses DOM terminal rows. The final runner uses the actual `result.plugin_pane.pane.pane_id` response and `.xterm-rows`. No app mock, screenshot substitution, or Ovis code change was used to bypass these failures.

Ovis logged its expected failed ping before the new test server started, recovery, missing Rust PTY executable, and Node PTY fallback. The real terminal attached through that Node fallback. Browser close produced a WebSocket 1005 diagnostic during teardown, after all assertions passed. These are retained in `browser.log`, not hidden as browser page errors.

## Isolation, limits, and handoff

All QA Herdr servers and child fixtures were stopped; a process-list check found none remaining. Private state and the isolated Ovis archive are retained under the temporary paths above for diagnosis. No live Ovis `:7317`, B1's `:7318`, installed integration, global plugin config, live Herdr session, production server, or credential store was changed.

No full Ovis regression suite, native macOS run, physical-phone browser, or provider-backed model run was performed. Phone evidence is Chromium viewport emulation with real terminal input, not an on-device software-keyboard check. This is a keyboard-driven terminal dashboard, not a touch-native card UI. Local task/result data is intentionally persisted; stale running rows remain visible rather than being represented as completed work.

The requested full TDD pipeline skill is absent at `~/.agents/skills/subagent-tdd-pipeline/SKILL.md`. The agreed override was prototype implementation with implementor-written focused tests. Existing tests were preserved. A new request-validation regression was added; there were no weakened, deleted, skipped, or otherwise authorized test changes.

Cheap checks and real Chromium evidence are green. No independent reviewer or authoritative final gate has approved this candidate. No unresolved implementation blocker remains within this prototype's scope.

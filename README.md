# Subagent extension

Delegates bounded tasks to Pi subprocesses (headless/Herdr), or explicitly selected native Orca-owned Pi workers. The Orca backend has a separate asynchronous [request/result API](docs/orca-api.md), not subprocess/isolation semantics. The remainder of this introduction and the general examples describe headless/Herdr unless stated otherwise. Ordinary calls use a built-in general-purpose agent and need no profile files. Children inherit the parent's model and thinking level and use normal Pi context-file discovery, extensions and compaction. Calls can override model, thinking, timeout and output limit. Every task must supply an explicit, non-blank `cwd`, including workflow resumes and each entry in `tasks` or `chain`; there is no fallback to the parent's directory. The child's project settings (including `defaultTools`) load from that directory. Management calls such as `list`, `cancel`, `closeAgent` and `closeWorkflow` do not require `cwd`.

## Usage

Ask naturally, for example:

- `Delegate the parser change to a subagent.`
- `Run two subagents in parallel: one for API routing and one for tests.`
- `Use a chain: investigate the code, then plan using {previous}.`

The parent model calls `subagent` in one of these modes:

```ts
{ task: "Implement ...", cwd: "/path/to/repo" }
{ tasks: [{ task: "Find ...", cwd: "/path/to/repo" }, { task: "Review ...", cwd: "/path/to/other-repo" }] }
{ chain: [{ task: "Investigate ...", cwd: "/path/to/repo" }, { task: "Plan from: {previous}", cwd: "/path/to/repo" }] }

// Persistent role session
{ action: "run", lifecycle: "workflow", workflowId: "workflow-123", agentId: "implementer", task: "Implement ...", cwd: "/path/to/repo" }
{ action: "run", lifecycle: "workflow", workflowId: "workflow-123", agentId: "reviewer", freshSession: true, task: "Review ...", cwd: "/path/to/repo" }
{ action: "list", workflowId: "workflow-123" }
{ action: "closeAgent", workflowId: "workflow-123", agentId: "implementer" }
{ action: "closeWorkflow", workflowId: "workflow-123" }
```

### Read-only reviewers

On headless/Herdr, set `readOnly: true` to allow only `read`, `grep`, `find`, and `ls`, intersected with any named profile allowlist. A profile with no matching tools gets no tools. The extension blocks other tool calls and disables extension discovery, MCP, skills, and prompt templates, loading only its own child helpers. This prevents model-invoked shell, file, and hosting writes; it is not an OS sandbox. Models that require a user extension may be unavailable in this mode.

### Background runs (headless/Herdr)

Single, parallel (`tasks`), and chain calls accept `background: true`. The tool returns a job id at once, so the parent can keep working or answer the user. One job covers the whole call: cancelling it stops every child in the batch or chain, and once the last child ends, the combined result is posted to the session as a `subagent-background-result` follow-up message that wakes the parent.

```ts
{ task: "Review ...", cwd: "/path/to/repo", background: true }   // -> "Started background subagent bg-1 ..."
{ tasks: [{ task: "...", cwd: "/path/to/repo" }, { task: "...", cwd: "/path/to/other-repo" }], background: true }   // one job, bg-2
{ action: "list" }                                            // shows running background jobs
{ action: "cancel", jobId: "bg-1" }                           // stops it; the cancel notice does not wake the parent
```

You can also manage them yourself without asking the agent: `/subagents` lists running jobs, `/subagents cancel` stops the only running job, and `/subagents cancel <jobId>` or `/subagents cancel all` picks which ones. Tab completes job ids.

Background runs need a long-lived session (interactive or RPC). In print mode (`-p`) Pi exits when the parent finishes its turn, which kills the child. Ending the session cancels all background jobs. The main agent's own edits are not covered by the file guard, so a background child and the parent can touch the same file.

### Choose a transport

Set the execution model in `subagents.json` inside Pi's agent directory (`getAgentDir()`, normally `~/.pi/agent/`; respects `PI_CODING_AGENT_DIR` / `--agent-dir`):

```json
{ "executionModel": "herdr" }
```

| `executionModel` | Behavior |
| --- | --- |
| `headless` | Default. Run a JSON-mode Pi child process without a visible worker tab, even inside Herdr. |
| `herdr` | Run in a temporary tab using the inherited Herdr caller context. Requires a local absolute `HERDR_SOCKET_PATH` and a non-blank `HERDR_PANE_ID` or `HERDR_WORKSPACE_ID` on a non-Windows host. Missing context warns and falls back to headless. |
| `orca` | Submit one native `worker-start --agent pi` assignment per `requestId`. Orca selects structured chat or terminal surface, creates the checkout/session and manages custody. Requires exact placement plus local caller identity on a non-Windows host. Explicit selection fails visibly or returns unresolved uncertainty; **never falls back**. |

**Backend scope:** `herdr-core` is explicitly excluded, not a supported or reserved backend. `executionModel: "herdr-core"` is invalid and warns before falling back to headless; per-call `transport: "herdr-core"` is rejected by the tool schema. `HC_TERMINAL_ID` and other `HC_*` variables do not participate in backend selection. This Orca adapter pins every CLI call to `--environment local`; remote/paired placement and Windows are unsupported, not headless fallback paths. Orca environment variables or an installed CLI alone never activate it. There is no extra enable flag.

A missing file or absent selection defaults to headless without a warning. Invalid values, a non-object JSON config, malformed JSON, or unreadable configuration warn and fall back to headless rather than blocking dispatch. Warnings appear as UI notifications when available, otherwise on stderr. Configuration is read for each tool dispatch (and at session start for explicitly configured Orca reconciliation), so edits apply to the next call. Management actions use the effective backend too; specify `transport: "orca"` when retrieving native requests if it is not configured.

The optional per-call `transport` overrides the file for every worker in that call, including `tasks`, `chain`, background jobs and workflow resumes:

```ts
{ task: "Review ...", cwd: "/path/to/repo", transport: "headless" }
{ task: "Implement ...", cwd: "/path/to/repo", transport: "herdr" }
{ task: "Review ...", transport: "orca", requestId: "ticket-review-1", orca: { worktree: "identity:EXACT_ORCA_IDENTITY" } }
```

It accepts `headless`, `herdr`, `orca`, and deprecated `herdr-tab`. An explicit override ignores the config file, even if that file is invalid or unreadable. There is no per-task override within a batch.

**Migration:** `defaultTransport: "headless"` remains supported but deprecated. `defaultTransport: "herdr-tab"` remains a deprecated **auto-detect alias**: use Herdr when its required context is present; otherwise warn and use headless. Per-call `transport: "herdr-tab"` has the same meaning and emits a deprecation warning. This alias only selects between `herdr` and `headless`; it never selects Herdr Core. Replace these with explicit `executionModel` / `transport` values. Precedence is **per-call `transport` > `executionModel` > legacy `defaultTransport` > headless**. If `executionModel` is present but invalid, it warns and uses headless rather than consulting the legacy key. Unconfigured sessions no longer automatically open Herdr tabs; opt in with `executionModel: "herdr"`.

### Watching workers in Herdr

With `herdr` selected, **Herdr TUI 0.9.5** (local Unix socket, protocol 22) gives each worker a fresh tab in the caller's workspace, at the task's `cwd`, without stealing focus. This includes parallel workers, individual chain steps, background jobs, and resumed workflow roles.

The tab streams assistant text as it is generated, even when the worker does not use tools. It also shows tool names and diagnostics. It is for observation only: steer or cancel work from the parent Pi session, not from the worker tab. Pi closes only the tab it created and reports the result in the parent. Closing a worker tab yourself interrupts the worker. After an ambiguous launch, Pi checks for the exact owned tab for up to four seconds and never starts a second copy headlessly. A tab created after that window may need manual cleanup; cleanup warnings are separate from the worker outcome. Herdr Desktop/Core is not supported. Fallback happens only when the required context is absent, before launch. Once Herdr is selected, socket, allocation or worker errors fail the dispatch rather than retrying headlessly, preventing duplicate execution.

If the result channel drops after launch, Pi waits up to seven seconds for evidence that the worker exited. A closed tab is not proof of exit. If Pi cannot confirm termination, the workflow role remains unavailable and its saved session is left intact: neither redispatch (including `freshSession`) nor workflow cleanup can clear that guard. Verify the worker is stopped before recovering the role manually.

Workflow recovery records from the earlier interactive Herdr/Core transport remain protected after migration: neither redispatch (including headless and `freshSession`) nor workflow cleanup can discard an unconfirmed worker. Quit the original Pi gracefully so its bridge records exit, or verify a reboot of the same Linux host, then retry. Recovery only reads saved proof; it never closes a persisted terminal or pane ID. The interactive/Core launcher is not used by the new execution models.

### Native Orca-owned workers

Explicit `executionModel: "orca"` or per-call `transport: "orca"` selects native owned Pi sessions. The extension never creates/adopts a terminal, spawns Pi, wraps its SDK/auth, adds child guards, signals workers, or deletes worktrees on this route. Normal Orca Pi configuration and sign-in apply. Orca safeguards and project instructions still apply; permissive does not authorize merge, deploy or credential access.

```ts
// First ticket: Orca allocates the checkout and starts the first native stage.
{ transport: "orca", requestId: "ticket-42-implement-1",
  lifecycle: "workflow", workflowId: "ticket-42", agentId: "implement",
  task: "Implement the approved ticket; report through the native preamble.",
  model: "openai/MODEL", thinking: "high",
  orca: { worktree: "new-child", repo: "id:ORCA_REPO_ID", name: "ticket-42", baseBranch: "develop" } }

// Native worker_done wakes the originating orchestrator. Retrieve bounded evidence.
{ transport: "orca", action: "result", requestId: "ticket-42-implement-1" }
{ transport: "orca", action: "closeAgent", requestId: "ticket-42-implement-1" }

// Only after outcome, liveness/custody and verification gates are checked:
// A NEW request ID starts a FRESH session in the SAME returned exact checkout.
{ transport: "orca", requestId: "ticket-42-review-1",
  workflowId: "ticket-42", agentId: "review", task: "Review the approved change.",
  orca: { worktree: "identity:RETURNED_EXACT_TICKET_IDENTITY" } }
```

Native sessions are **generic and permissive**, without extension-imposed read-only/tool allowlists, discovery/MCP isolation or nested-delegation guards. `readOnly: true`, profiles, `maxTokens`, `workflowMaxTokens`, `cwd` and `timeoutMinutes` are explicitly rejected, not silently enforced. Use native placement and cancellation; omitted model/thinking uses Orca/Pi defaults, not a hidden parent-model override. Thinking requires an explicit model. Every native request is asynchronous; it does not use `bg-*` jobs or resume a previous Pi conversation. `tasks`/`chain` are rejected on Orca: orchestrators submit individual assignments and own sequencing.

Status returns exact Task/Dispatch/Run/workspace/host/session identities, native receipts, outcome, liveness, release/custody, evidence availability and notification state separately. Idle screens and CLI exit zero are not completion. Missing start mutation IDs remain missing; read-request or Task/Dispatch IDs never substitute. A failed/unknown launch never triggers another backend or a replacement assignment.

New allocations keep normal Orca repository setup behavior unless `orca.setup: "skip"` is explicitly requested. That option forwards native `--setup skip` and is rejected on existing-checkout reuse. The scoped no-install smoke always skips setup hooks.

Durable request/results live under `$XDG_STATE_HOME/pi-subagents/orca/` (default `~/.local/state/pi-subagents/orca/`), independent of Pi's potentially temporary per-session agent directory. Keep any state-home override outside Git and temporary directories. Same request ID + same execution parameters retrieves the attempt after restart/completion; different parameters reject. Capture is bounded and marked truncated/incomplete, not secret redaction; full transcript capture is not enabled. Evidence is retained for all outcomes without age pruning, until explicit `deleteEvidence`; minimal durable tombstones prevent replay execution afterwards.

Orca's native completion reports notify the originating orchestrator immediately. On the next originating turn/restart or explicit `reconcile`/`result`, the adapter saves available bounded evidence and sends one evidence-ready notification to the saved origin. Unavailable origins/delivery remain pending/unknown and retrievable; persistence failure blocks notification/handoff. Restart reconciliation never relaunches work or advances a stage. If a launch response and its native mutation ID are both lost, the request remains unresolved; absence of an Orca receipt is never proof that nothing ran.

Cancellation and close relay exact guarded `worker-stop`/`worker-release` operations. Retained, pending and unknown receipts stay visible; they do not authorize raw cleanup or another stage. Release preserves the ticket checkout. The orchestrator separately authorizes final Orca workspace cleanup after verification/ship custody is clear. There is no platform-wide writer exclusion or OS containment; per-request duplicate suppression is bookkeeping, not filesystem protection.

See [API and recovery details](docs/orca-api.md) and the [authorization-gated native smoke](docs/orca-native-smoke.md). Extension implementation, live acceptance, installation/publication and availability of the separately maintained [custom-workflow skill](https://github.com/markdlabrecque/custom-workflow) are distinct: this repository does not install or update that skill.

## Managed workflows: named profiles (headless/Herdr only)

This is a breaking tool-contract change. To retain named profiles, set `PI_SUBAGENT_PROFILES=1` in the launching process and relaunch Pi. Only the exact value `1` enables them; changing the environment after registration does not change the running session. Factory's owner must update and verify its launcher before Factory adopts this version. This extension does not change Factory.

In ordinary sessions, remove `agent`, `agentScope` and `confirmProjectAgents` from calls, including entries in `tasks` and `chain`. These legacy fields are rejected rather than ignored. For example, change `{ agent: "worker", task: "Implement ...", cwd: "/path/to/repo" }` to `{ task: "Implement ...", cwd: "/path/to/repo" }`. A workflow's `agentId` remains its stable role identifier, not a profile selector. Existing named-profile workflow sessions cannot be resumed as general-purpose: relaunch with profiles enabled or use a new workflow identity. You can still list or close them in ordinary mode. No profile files or workflow data need deletion.

In profile-enabled sessions, select exact names for every task:

```ts
{ agent: "worker", task: "Implement ...", cwd: "/path/to/repo" }
{ lifecycle: "workflow", workflowId: "workflow-123", agentId: "implementer", agent: "worker", task: "Implement ...", cwd: "/path/to/repo" }
```

Use the `list_agent_profiles` tool to see profiles currently discoverable by the extension, including their source and configuration. It accepts `agentScope: "user"` (default), `"project"`, or `"both"`; project-local profiles are listed but are still subject to confirmation when launched.

Profiles live in `~/.pi/agent/agents/*.md`.  Project profiles in `.pi/agents/*.md` are disabled by default and require `agentScope: "project"` or `"both"`; interactive runs ask for confirmation.

```markdown
---
name: worker
description: General implementation agent
tools: read, grep, find, ls, bash, edit, write
model: optional-provider/optional-model
thinking: medium
maxTokens: 16384
---

Agent-specific system instructions.
```

Omit `model` to inherit the parent's selected model. Thinking resolution is per-call override, then profile `thinking`, then parent level. A trusted workflow extension may inject a persisted role thinking as the per-call value for workflow-lifecycle dispatches when the caller did not explicitly provide `thinking`; this happens again on resumed jobs. Terminal calls are unchanged. `maxTokens` is an optional positive-integer output limit. Its resolution is per-call override, then a persisted workflow-agent limit on resume, then profile `maxTokens`, then a workflow role limit (`workflowMaxTokens`). Invalid values are ignored; effective limits are clamped to the selected model's configured `maxTokens`. Terminal calls without a per-call/profile limit do not receive a token override. Supported profile thinking values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`; invalid thinking profiles are ignored. A tool-call `model` override has highest priority. Tool allowlists are configured per profile; omitting `tools` uses Pi's default active tools except `subagent`.

### Profiles from other extensions

An extension or Pi package can offer profiles without writing files into `~/.pi/agent/agents`. It registers a provider in a global map that every extension in the process shares, whatever its module root:

```ts
const key = Symbol.for("pi-subagents.agent-providers");
const providers = ((globalThis as any)[key] ??= new Map());
providers.set("my-package", () => [
  { name: "my-package:worker", description: "...", tools: ["read", "bash"], thinking: "medium", systemPrompt: "...", filePath: "/abs/worker.md" },
]);
```

Providers are called on every discovery, so edits to their sources apply to the next dispatch. Their profiles count as user scope; a file in `~/.pi/agent/agents` with the same name wins. Entries without `name`, `description` or `systemPrompt`, or with an invalid `thinking`, are skipped.

## Isolation and lifecycle (headless/Herdr only)

- Terminal lifecycle (the default) preserves the original one-job behavior.
- Workflow lifecycle persists metadata under `~/.pi/agent/runtime/subagent-workflows/` and resumes the same session for a stable `(workflowId, agentId)`, including its resolved output-token limit. `freshSession: true` starts a new context without deleting a running or retained session.
- Each child gets its own persisted session directory while running.
- Successful terminal run directories and sessions are deleted after all tasks finish.
- Failed run directories remain under the system temporary directory for 24 hours, and their paths are returned to the parent.
- `closeWorkflow` is the single cleanup action used by the `subagent` tool. Concurrent requests share one in-flight close. It aborts running children (including runs still preparing their first metadata write), waits for their exits, removes successful sessions and metadata, and retains only failed diagnostics for a fresh 24-hour window. Cleanup errors leave workflow metadata intact for recovery or retry. Parent cancellation propagates SIGTERM and then SIGKILL after five seconds without silently deleting resumable workflow state.
- `closeAgent` likewise waits for a running child, clears its active-widget entry, removes successful sessions, and retains aborted/failed agent diagnostics for 24 hours.
- A workflow agent rejects a concurrent run for the same stable `(workflowId, agentId)`. Workflow metadata updates are serialized across agents in the same workflow. This does not serialize their file changes.
- Chains stop at the first failed child.
- Child agents cannot invoke `subagent`.

## Version 1.0 breaking release notes

1.0 removes file ownership enforcement, preexisting-file protection, the mutation mutex, shell backups, auditing and restoration, mutation failure records and counters, and the per-turn bash limit. Children can edit the same file in successive stages and use normal shell tools without extension-managed coordination files. Nested delegation prevention, same-role workflow run exclusion, metadata synchronization, cancellation, cleanup and failed-run retention remain.

This extension does not automatically commit any child work, including Git tasks. Read-only and non-Git tasks need no commits. Stage commits require caller authorization, not merely a child dispatch. No package or release publication is part of this change.

### Migration to serial stage handoffs

Callers must manage serial writing stages in an isolated Git worktree. Run only one writing agent at a time, including shell commands and repairs. Parallel same-worktree mutation remains unsafe. Parallel read-only work is appropriate only when it cannot race with a writer. There is no single-writer enforcement and no sandbox: subprocess isolation separates sessions, not filesystem permissions. Git does not protect uncommitted, ignored, external or shared files.

Before each writing stage, inspect the branch, HEAD SHA and dirty status. Surface unexpected work before writing. Inherited partial work requires explicit authorization before continuing; do not assume that a prior dispatch authorized its adoption or removal.

For an authorized stage commit, explicitly stage only task-scoped files, for example `git add -- parser.ts tests/parser.test.mjs`, rather than staging the entire checkout. Hand off the commit SHA, changed scope, actual test commands and results, and outstanding work. Expected red tests are successful test-stage output when the caller authorized that stage; they are not a successful implementation handoff. Implementors may edit the same files in the next serial stage.

Read-only reviewers never commit. Repairs commit their fixes and report the new SHA. Authorized recoverable partial work may be saved as an explicitly incomplete checkpoint, but never presented as successful stage output. Failed stages report diagnostics and unresolved work without silently committing.

Keep intermediate commits through review. Compare the original test baseline, the test-stage changes and each implementation/repair stage diff so acceptance tests cannot be quietly weakened. After repairs or rebases, rerun the tests and bind review to the actual resulting SHA, not a superseded revision. Squash only the final PR after review, preserving intended changes and the recorded stage handoffs.

Workflow `list` details report cumulative active run time separately from persistent idle/waiting time, so between-dispatch waiting is never charged as active execution.

## Tests

Use Node.js 22.18+ (native TypeScript type stripping) and an installed Pi runtime:

```sh
node --test tests/*.test.mjs
```

The lifecycle suite discovers Pi in `~/.local/lib/node_modules` or the global npm prefix. For another installation layout, set `PI_TEST_AGENT_ROOT` to the `@earendil-works/pi-coding-agent` package directory:

```sh
PI_TEST_AGENT_ROOT=/path/to/node_modules/@earendil-works/pi-coding-agent node --test tests/*.test.mjs
```

Config selection, native receipt mapping, replay/recovery, bounded all-outcome evidence, tombstones and originating notifications are unit-tested. A fake native CLI exercises the real subprocess boundary and extension routing without creating agents; no-opt-in regressions retain headless/Herdr restrictions, fallback and retention. Legacy socket/permit tests cover migration guards only, not native Orca acceptance. The separately authorized [native smoke](docs/orca-native-smoke.md) is still required to prove actual owned launch/report/release and same-checkout stage reuse.

## UI

Experimental: subagent dispatches also publish `pi:activity/v1` lifecycle events for opt-in observers. Unlike the metrics events above, activity events may include task or result text.

The `Agents` widget shows each active agent in a boxed card with its name, elapsed time, model/thinking level, current tool call and tool duration, context usage. While no tool is active, it shows `thinking...`. Cards are arranged horizontally across the available terminal width and wrap onto additional rows on narrower screens.

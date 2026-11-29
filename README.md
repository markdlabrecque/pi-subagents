# Subagent extension

Delegates bounded tasks to isolated Pi subprocesses. Ordinary calls use a built-in general-purpose agent and need no profile files. Children inherit the parent's model and thinking level and use normal Pi context-file discovery, extensions and compaction. Calls can override model, thinking, timeout and output limit. Every task must supply an explicit, non-blank `cwd`, including workflow resumes and each entry in `tasks` or `chain`; there is no fallback to the parent's directory. The child's project settings (including `defaultTools`) load from that directory. Management calls such as `list`, `cancel`, `closeAgent` and `closeWorkflow` do not require `cwd`.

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

Set `readOnly: true` on either transport to allow only `read`, `grep`, `find`, and `ls`, intersected with any named profile allowlist. A profile with no matching tools gets no tools. The extension blocks other tool calls and disables extension discovery, MCP, skills, and prompt templates, loading only its own child helpers. This prevents model-invoked shell, file, and hosting writes; it is not an OS sandbox. Models that require a user extension may be unavailable in this mode.

### Background runs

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
| `orca` | Run an interactive Pi child in an unfocused Orca terminal in the caller's local workspace. Accepts terminal context (`ORCA_TERMINAL_HANDLE`) or structured-chat context (`ORCA_STRUCTURED_SESSION` plus `ORCA_AGENT_SESSION_ID`) on a non-Windows host. Missing context or failed read-only CLI preflight warns and falls back to headless. |

**Backend scope:** `herdr-core` is explicitly excluded, not a supported or reserved backend. `executionModel: "herdr-core"` is invalid and warns before falling back to headless; per-call `transport: "herdr-core"` is rejected by the tool schema. `HC_TERMINAL_ID` and other `HC_*` variables do not participate in backend selection. Orca supports local execution only; paired/SSH execution hosts and Windows hosts fall back before allocation because the worker uses a local private socket and filesystem bridge.

A missing file or absent selection defaults to headless without a warning. Invalid values, a non-object JSON config, malformed JSON, or unreadable configuration warn and fall back to headless rather than blocking dispatch. Warnings appear as UI notifications when available, otherwise on stderr. Configuration is read once per dispatch (for the whole batch or chain), so edits apply to the next dispatch; management calls do not read it.

The optional per-call `transport` overrides the file for every worker in that call, including `tasks`, `chain`, background jobs and workflow resumes:

```ts
{ task: "Review ...", cwd: "/path/to/repo", transport: "headless" }
{ task: "Implement ...", cwd: "/path/to/repo", transport: "herdr" }
{ task: "Review ...", cwd: "/path/to/repo", transport: "orca", readOnly: true }
```

It accepts `headless`, `herdr`, `orca`, and deprecated `herdr-tab`. An explicit override ignores the config file, even if that file is invalid or unreadable. There is no per-task override within a batch.

**Migration:** `defaultTransport: "headless"` remains supported but deprecated. `defaultTransport: "herdr-tab"` remains a deprecated **auto-detect alias**: use Herdr when its required context is present; otherwise warn and use headless. Per-call `transport: "herdr-tab"` has the same meaning and emits a deprecation warning. This alias only selects between `herdr` and `headless`; it never selects Herdr Core. Replace these with explicit `executionModel` / `transport` values. Precedence is **per-call `transport` > `executionModel` > legacy `defaultTransport` > headless**. If `executionModel` is present but invalid, it warns and uses headless rather than consulting the legacy key. Unconfigured sessions no longer automatically open Herdr tabs; opt in with `executionModel: "herdr"`.

### Watching workers in Herdr

With `herdr` selected, **Herdr TUI 0.9.5** (local Unix socket, protocol 22) gives each worker a fresh tab in the caller's workspace, at the task's `cwd`, without stealing focus. This includes parallel workers, individual chain steps, background jobs, and resumed workflow roles.

The tab streams assistant text as it is generated, even when the worker does not use tools. It also shows tool names and diagnostics. It is for observation only: steer or cancel work from the parent Pi session, not from the worker tab. Pi closes only the tab it created and reports the result in the parent. Closing a worker tab yourself interrupts the worker. After an ambiguous launch, Pi checks for the exact owned tab for up to four seconds and never starts a second copy headlessly. A tab created after that window may need manual cleanup; cleanup warnings are separate from the worker outcome. Herdr Desktop/Core is not supported. Fallback happens only when the required context is absent, before launch. Once Herdr is selected, socket, allocation or worker errors fail the dispatch rather than retrying headlessly, preventing duplicate execution.

If the result channel drops after launch, Pi waits up to seven seconds for evidence that the worker exited. A closed tab is not proof of exit. If Pi cannot confirm termination, the workflow role remains unavailable and its saved session is left intact: neither redispatch (including `freshSession`) nor workflow cleanup can clear that guard. Verify the worker is stopped before recovering the role manually.

Workflow recovery records from the earlier interactive Herdr/Core transport remain protected after migration: neither redispatch (including headless and `freshSession`) nor workflow cleanup can discard an unconfirmed worker. Quit the original Pi gracefully so its bridge records exit, or verify a reboot of the same Linux host, then retry. Recovery only reads saved proof; it never closes a persisted terminal or pane ID. The interactive/Core launcher is not used by the new execution models.

### Watching workers in Orca

Set `executionModel: "orca"` (or pass `transport: "orca"`) to open a real Pi TUI without changing focus. Each worker, including parallel tasks, chain steps, background jobs and resumed workflow roles, gets its own terminal in the caller's exact workspace. Its working directory is the task's `cwd`. Use the parent session to cancel work; do not send input to the worker TUI.

The CLI executable is selected once: `ORCA_CLI_COMMAND`, otherwise `orca-dev` with `ORCA_DEV_REPO_ROOT`, otherwise `orca-ide` on Linux or `orca` elsewhere. A failed selected executable never falls through to another build (and Linux never starts the GNOME Orca screen reader). The read-only `worktree current` preflight resolves structured chats as well as terminal callers without using focused UI state. Preflight failure warns and runs headlessly. Once terminal allocation is attempted, any allocation, bridge or worker error fails the attempt **without a headless retry**.

A trusted one-shot runner is supplied as the terminal's startup command because Orca's agent launcher cannot forward Pi's extension/session/tool flags. Task text, credentials and the child environment travel only over a private local socket, not the CLI command. Pi retains real terminal stdio. Results, usage and tool progress come exclusively from the structured Pi bridge (`herdr-bridge.ts`), never terminal reads or screen text. Success requires both an observed child exit and the bridge's successful settlement record. Read-only restrictions, model/thinking/maxTokens overrides, child delegation guards, workflow sessions and transcript retention are shared with the other execution models.

Cancellation, parent shutdown, `closeAgent` and `closeWorkflow` stop the owned child through the socket lease and wait for observed exit. Losing the parent connection also stops the child. Workflow recovery proof is persisted **before allocation**. If termination cannot be proved, redispatch (even headless or `freshSession`) and cleanup refuse to discard the role/session. New recovery records use a versioned, single-use launch permit created before proof persistence and terminal allocation. After receiving start, the runner must atomically claim that permit before spawning Pi. Recovery can instead atomically revoke an unclaimed permit and persist a stopped marker, safely recovering even if the parent crashed before allocation; a late runner then refuses to spawn. A claimed permit is not stop proof. Recovery accepts revocation, the runner's observed-exit marker, or a verified reboot of the same Linux host; absent sockets/permits and bridge settlement claims alone are insufficient. After stop proof, a missing first-run session path is recovered only from valid Pi transcripts in the saved session directory, not bridge-local files.

Cleanup closes only the exact runtime-scoped terminal handle from this dispatch's allocation receipt, and refuses to close it if the Orca runtime changed. The exact-handle close contract atomically rejects `terminal_handle_stale` if the runtime changes between the check and close; it never targets a replacement terminal. Persisted recovery records never authorize terminal closes. A lost/malformed allocation receipt or changed runtime can leave a terminal requiring manual cleanup; no replacement handle is guessed or recovered by title/list. Cleanup warnings remain separate from the worker's outcome. Unconfirmed recovery scratch directories are retained to preserve exit proof.

Parallel mode is used only when the parent explicitly supplies `tasks`. Limits are 8 tasks, 4 concurrent tasks, and 30 minutes per child. Each child's model-visible reason, diagnostics, and output share a 50 KB budget.

## Managed workflows: named profiles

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

## Isolation and lifecycle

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

Config resolution and Orca executable/receipt validation are unit-tested. Dispatch tests use local socket/child fixtures and a fake Orca CLI executable to prove unfocused interactive invocation, structured-only results, workflow resume, cancellation/closure, preflight-only fallback and stale-runtime/recovery safety. They do not contact a live terminal server or model provider.

## UI

Experimental: subagent dispatches also publish `pi:activity/v1` lifecycle events for opt-in observers. Unlike the metrics events above, activity events may include task or result text.

The `Agents` widget shows each active agent in a boxed card with its name, elapsed time, model/thinking level, current tool call and tool duration, context usage. While no tool is active, it shows `thinking...`. Cards are arranged horizontally across the available terminal width and wrap onto additional rows on narrower screens.

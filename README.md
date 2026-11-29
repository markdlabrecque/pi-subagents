# Subagent extension

Delegates bounded tasks to isolated Pi workers, either headless or in interactive Herdr or Herdr Core terminals. Ordinary calls use a built-in general-purpose agent and need no profile files. Children inherit the parent's model and thinking level and use normal Pi context-file discovery, extensions and compaction. Calls can override model, thinking, timeout and output limit. Every task must supply an explicit, non-blank `cwd`, including workflow resumes and each entry in `tasks` or `chain`; there is no fallback to the parent's directory. The child's project settings (including `defaultTools`) load from that directory. Management calls such as `list`, `cancel`, `closeAgent` and `closeWorkflow` do not require `cwd`.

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

### Choose a transport

With no configuration, workers run headless as before. To default to one interactive Herdr terminal per worker without moving focus, put the following in `subagents.json` in Pi's agent directory (`getAgentDir()`, normally `~/.pi/agent`):

```json
{"defaultTransport":"herdr-tab"}
```

A top-level `transport: "headless"` or `transport: "herdr-tab"` overrides a valid default for the whole call, including `tasks` and `chain`. No project file sets the transport. An invalid or unreadable config blocks dispatch, including explicit overrides, but not listing, cancelling, or closing existing work.

```ts
{ transport: "herdr-tab", task: "Review the parser diff", cwd: "/path/to/repo", readOnly: true }
```

`herdr-tab` chooses the backend from the current Pi process's inherited terminal context, not from which binaries happen to be installed:

- **Herdr Core** (`HC_TERMINAL_ID`): targets the parent terminal's Core instance using `HC_TERMINAL_SOCKET` when available and starts an interactive Pi child in a new unfocused tab. For an Ovis-created tab, the extension sets and verifies the worker's Core labels directly. For other terminals, it uses the local Herdr App layout if available. If there is no App window, it uses Core labels instead: the child joins the parent's workspace if it has a space ID, or gets a new workspace if the parent is unplaced (for example, under Ovis's **Other terminals**). Uses `hc` (tested with 0.1.21) and optionally `herdr-app` (tested with 0.1.16); override paths with `HC_BIN_PATH` and `HERDR_APP_BIN_PATH` if needed.
- **Legacy Herdr** (`HERDR_PANE_ID`): verifies the parent pane's workspace, creates an unfocused tab there, and starts interactive Pi. Uses `herdr` (0.9.5); set `HERDR_BIN_PATH` if needed.

If neither marker is set, both are set, or the selected backend is unavailable, the call fails rather than trying another backend or falling back to headless. Both backends are local and require `pi` on the terminal server's `PATH`. The server supplies the child's ordinary environment and credentials; the extension passes only explicit child, agent-dir, workflow, and bridge settings, not the current process's full environment.

Both transports return results through `subagent`. After the terminal backend accepts a prompt, Pi must acknowledge `agent_start` within eight seconds. Results come from structured Pi events, not terminal output. A settled worker exits, leaving the legacy shell or the finished Core terminal available for inspection. Only the exact transcript reported by a successful settled Pi exit is saved. A cancelled or failed run leaves the prior transcript and its saved pointer unchanged, including when `freshSession` was requested.

On cancellation or startup failure, the extension verifies the owned terminal, asks a running Pi to stop with Escape, and waits briefly for the bridge to record the exit. If necessary, it verifies the terminal again before closing the legacy pane or killing the Core terminal. A timed-out legacy tab creation can leave an empty shell but does not start Pi. A Core launch without a verified address can leave a named terminal, but the extension does not submit a task to it. If a launch was attempted but stop is unconfirmed, the workflow retains its recovery record and bridge directory across reloads. That role cannot run again (even headless or with `freshSession`), and `closeAgent` and `closeWorkflow` refuse to remove it until stop is proved. A close or kill acknowledgement, missing terminal, or unavailable socket is not exit proof; recovery never closes a saved terminal or pane ID.

To recover, identify the original worker by the unique tab label or terminal name in the error and quit that Pi gracefully so its bridge can record the exit, then retry the close or run. If no exit record can be produced (for example, after a hard kill), a verified reboot of the same Linux host also clears the lock. If neither proof is available, the role stays locked. Terminal jobs have no persistent workflow lock; if their cleanup is unconfirmed, verify the named worker has stopped before dispatching another writer in that worktree.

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

Parallel mode is used only when the parent explicitly supplies `tasks`. Limits are 8 tasks, 4 concurrent tasks, 30 minutes per child, and 50 KB of model-visible output per child.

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
- `closeWorkflow` is the single cleanup action used by the `subagent` tool. Concurrent requests share one in-flight close. It aborts running children (including runs still preparing their first metadata write), waits for their exits, removes successful sessions and metadata, and retains only failed diagnostics for a fresh 24-hour window. Cleanup errors leave workflow metadata intact for recovery or retry. Headless cancellation propagates SIGTERM and then SIGKILL after five seconds. Herdr cancellation uses the owned terminal cleanup described above. Neither silently deletes the last resumable workflow transcript.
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

## UI

Experimental: subagent dispatches also publish `pi:activity/v1` lifecycle events for opt-in observers. Unlike the metrics events above, activity events may include task or result text.

The `Agents` widget shows each active agent in a boxed card with its name, elapsed time, model/thinking level, current tool call and tool duration, context usage. While no tool is active, it shows `thinking...`. Cards are arranged horizontally across the available terminal width and wrap onto additional rows on narrower screens.

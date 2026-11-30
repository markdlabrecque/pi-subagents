# Native Orca adapter API

This interface is available only with an **explicit effective** `transport: "orca"`
or `executionModel: "orca"`. Precedence remains per-call transport, executionModel,
legacy defaultTransport, default headless. ORCA environment variables do not opt in.
Invalid non-Orca configuration/legacy handling is unchanged. An explicit Orca
selection without supported context fails; CLI errors/unknown launches do not retry
headlessly or through Herdr. No extra enable flag is required.

## Runtime boundary

The adapter invokes supported public CLI APIs, pinned to `--environment local`:

- `orchestration worker-start --agent pi --spec-file - --from <captured-origin>`
- `worktree show --worktree <exact-selector>` (read-only instance resolution)
- `orchestration worker-show`, `worker-read --source auto --limit 40`, `task-list`
- `orchestration request-show` when an explicit native mutation ID is available
- `orchestration worker-stop`, `worker-release`, and originating notification `send`

The selected executable is `ORCA_CLI_COMMAND`, else `orca-dev` with
`ORCA_DEV_REPO_ROOT`, else `orca-ide` on Linux / `orca` elsewhere. A broken selected
executable never falls through to another build. Windows and remote execution are
not supported by this adapter. Native Orca authority/trust safeguards are respected;
a dispatched worker cannot impersonate a coordinator to evade a refused launch.

Task input is sent once on stdin to native tracked handover. No positional Pi task,
terminal creation/adoption, custom agent spawn, SDK/auth adapter, credential copy,
raw signal or worktree removal is performed. Orca chooses the session surface;
a returned `structworker_*` handle is not a raw terminal API handle.

`worker-start` uses its public concise JSON receipt, whose structured-Pi shape has
been observed; other orchestration calls request full JSON projections/receipts.
`worktree show` does **not** accept `--full`. Nonzero exit status can contain a valid
`stop_unknown`, `release_unknown` or failed-start receipt and must not discard it.

## Run parameters

| Parameter | Meaning |
| --- | --- |
| `requestId` | Required, stable logical assignment ID. New intentional attempts need new IDs, decided by the orchestrator. |
| `task` | Required, nonblank native assignment spec. Native preamble supplies legitimate completion reporting. |
| `orca.worktree` | Required: `new-child`, `new-top-level`, or exact `identity:`, `id:`, `folder:` selector. `current`, names, branches and paths are rejected. |
| `orca.repo` | Required exact repo selector when allocating a new ticket checkout. |
| `orca.name`, `orca.baseBranch` | Optional new-checkout allocation options. Rejected with an existing selector. |
| `orca.setup` | Optional `"skip"` for a new allocation: forwards native `--setup skip` to suppress repo-defined setup hooks. Omit for normal native setup semantics (hooks may run). Rejected on reuse; other policy values are not exposed by this adapter. |
| `orca.runId` | Optional explicit native Run ID; otherwise native coordinator binding applies. |
| `model`, `thinking` | Optional native Pi model/thinking. Thinking requires an explicit provider/model. Omitted values use native defaults, not parent inheritance. |
| `workflowId`, `agentId` | Optional extension grouping for list/close; not profile names, native identities, or automatic stages. Workflow lifecycle requires both. |

Every run returns asynchronously. `background: true` is unnecessary; there is no
`bg-*` job ID. `freshSession` does not resume native conversations: every new request
uses a fresh native session. `tasks`/`chain` are rejected: submit one tracked assignment
per request, with stage/batch decisions in the orchestrator. No automatic next stage,
retry, merge, deploy or final cleanup is implemented.

Sessions are **generic and permissive**. `readOnly: true`, named profiles/profile
options, tool allowlists, `maxTokens` and `workflowMaxTokens` are unsupported and
explicitly rejected. So are `cwd` and `timeoutMinutes`: Orca owns checkout placement
and session lifetime. No child guards, discovery/MCP isolation or delegation bans
are installed on this path. Project/user instructions and Orca safeguards still apply.
Headless/Herdr restrictions and session/timeout behavior are unchanged.

## Management actions

Every native management call must still resolve to Orca (use `transport: "orca"`
if configuration may have changed):

```ts
{ transport: "orca", action: "list", workflowId: "ticket" }
{ transport: "orca", action: "status", requestId: "ticket-stage-1" }
{ transport: "orca", action: "result", requestId: "ticket-stage-1" }
{ transport: "orca", action: "reconcile", requestId: "ticket-stage-1" }
{ transport: "orca", action: "cancel", requestId: "ticket-stage-1" }
{ transport: "orca", action: "closeAgent", requestId: "ticket-stage-1" }
{ transport: "orca", action: "closeAgent", workflowId: "ticket", agentId: "implement" }
{ transport: "orca", action: "closeWorkflow", workflowId: "ticket" }
{ transport: "orca", action: "deleteEvidence", requestId: "ticket-stage-1" }
```

`list` reads the durable ledger without refreshing Orca. `status`/`result`/`reconcile`
refresh status, bounded output and the exact Task result when available, then attempt
an evidence-ready notification after successful persistence. An unreadable native
record or missing output is explicitly unavailable/incomplete, not successful work.

`cancel` durably records the cancellation request and relays guarded exact-Dispatch `worker-stop`. Missing Dispatch identity leaves cancellation pending, not guessed. Once the saved exact Dispatch arrives, launch completion or restart reconciliation honors that existing intent through the same exclusive stop reservation; `stop_reserved` records admission, not proven exit, and unknown stop receipts are never retried. A tool abort during submission relays stop after the exact launch receipt is saved; aborting the parent is not itself proof of native exit. Close actions request stop for
unsettled assignments, reconcile, and request release only for a terminal native
assignment. A retained/unknown stop is not silently replaced by release or abandonment.
Close never deletes the ticket checkout or extension evidence. Each adapter stop/release
operation has an exclusive durable reservation; repeating the action retrieves that
operation instead of blindly replaying a potentially unknown mutation. Further
operator-authorized native recovery uses the exact native receipt's supported recovery
commands, not raw terminal close, guessed handles or an automatic new assignment.

## Returned records

`details.mode` is `"orca"`, `details.requests` contains structured durable records.
`details.results` is empty because native workers are not subprocess exit-code results.
The text content is the same bounded structured records, not a fabricated assistant
completion or extracted PTY screen.

- `identity`: exact Dispatch/Task/Run/workspace/host/session identities as returned.
  `workspaceSelector` is the stable instance selector resolved by Orca. Reuse it for
  later stages; do not allocate another checkout. `nativeRequestId` is recorded only
  when explicitly returned as a native mutation ID. `launchReceiptId`, if present,
  is only an envelope correlation ID and is never substituted for a mutation ID.
- `submission`: submitting, tracked, unknown, or rejected (e.g. readonly placement
  refusal before any start). A tracked assignment can still fail or remain unknown.
- `state.assignment`, `state.liveness`, `state.custody`, `state.release`: distinct
  native projection fields. Ready/idle screens, CLI exit zero and accepted reports
  are not interchangeable with process exit/release. Unknown fields remain unknown.
- `state.resultAvailability`: availability of durable bounded captures, not an
  independent claim that the assignment was accepted as successful. Previously
  captured results remain available even when the current native source expires.
- `evidence`: available bounded start/status/workspace/output/report/request/error
  receipts, with explicit `truncated` and `incomplete` markers. Accepted native Task
  reports are retained separately from partial transcript output. Missing, malformed,
  prior-Dispatch or outcome-mismatched Task reports are explicitly incomplete, not
  accepted completion evidence for the current attempt.
- `observations`: latest bounded native status/output/report/error observations.
  Errors, unavailable or foreign-attempt data are incomplete and do not overwrite
  the retained valid `evidence.output`/`evidence.report` captures. After validated
  native status, output and accepted Task-report reads are independent: an output
  transport error is an incomplete `source: "output"` diagnostic and cannot suppress
  the first accepted report lookup (or erase known native liveness). Report-source
  errors likewise do not discard valid output. Status failure/foreign identity
  still blocks both downstream reads and leaves liveness unknown. Capture/snapshot
  persistence is outside all native-source error catches and still throws to block
  automatic handoff; report availability does not turn a persistence fault into success.
- `operations`: saved exact stop/release receipts and explicitly returned mutation
  request IDs, independent of assignment outcome. Supported controls return the ID
  at `result.mutation.requestId`, copied separately into `operations[action].nativeRequestId`.
  The prior direct `result.requestId` form remains adapter/fixture compatibility,
  not a claim about the currently observed native shape. Every present ID claim must
  be a nonblank string and all claims must agree exactly; explicit null/empty/foreign
  claims do not fall back to another field. A present `mutation` container must be
  a non-null, non-array object. Missing ID claims stay absent: envelope, message,
  Dispatch/Task/Run/session and original launch IDs are never substitutes.
  Malformed/contradictory claims leave the operation `unknown` with a bounded
  `diagnostic` and the unchanged bounded raw receipt, not an accepted ID or retry.
  Identity-only recovery fragments persist validated IDs **before** operation snapshot
  publication and supply them to live records as well as tombstones after interrupted
  publication/deletion. Existing operation state and receipt remain unchanged;
  an unknown reservation plus known ID is still unknown. Conflicting exact IDs or
  invalid/unsupported operation recovery metadata fail closed, never authorize retry.
  This normalization applies to new control responses only: reading/replaying an
  older saved receipt does not backfill missing normalized IDs, rewrite its evidence,
  or repeat its mutation. Historical records may still have the correct ID only in
  raw evidence; any enrichment or native recovery requires separate authorization.
- `notification`: pending, sent, or unknown for the adapter evidence-ready message.
  Native worker_done delivery is managed by Orca; this field does not claim delivery
  merely because the worker reported or the CLI exited zero.

## Accepted Task-report attribution

A supported native Task result need not contain `dispatchId`. For that shape the
adapter requires an intact native relation: concise `worker-start` returns
`dispatchId`, `taskId`, `terminal`; full `worker-show` returns
`dispatch.id`, `dispatch.taskId`, `dispatch.assigneeHandle`. Either tuple must match
the saved Dispatch/Task/session exactly. The Task row ID must match that Task (and
its `run_id`, when present, the saved Run), while the result must have
`provenance: "worker_report"`, the native assignment outcome, a nonblank body and
**both** `reportedBy` and `completedBy` equal to that exact native session handle.
Identity fields alone, Task status alone, timestamps and message/envelope IDs are
not substitutes for the native tuple. Every supported present Dispatch, Task, Run
and session claim is cross-checked against its aliases and the saved exact identity
**before** learning any new ID or trusting projection outcome/liveness/custody/release.
This includes `dispatch.task_id`, `projection.id` / `dispatchId` / `taskId` / `runId`,
the concise launch fields and previously supported `task.id` / `run.id` positions;
precedence is not permission to ignore a contradictory alias. Fresh and migrated
report attribution use the same consistency check, including Run claims. Missing/null
optional aliases are not contradictions; full projection fields are not mandatory
on concise launches. No chat-session/terminal aliases are guessed.

Supported workspace **addresses** are also cross-checked together and against any
saved `workspaceId` before learning identities, trusting state or deriving fresh
native-tuple attribution: `worker.worktreeId`, `projection.workspace.id`, concise
`workspace` string and the existing `worktree.id` compatibility fallback. This is
not a claim that all positions occur together in native output. Missing/null aliases
remain optional. Names, display labels and cwd are not address claims. Native
resolution of `id:` / `identity:` / `folder:` selectors remains separate: selector
syntax is not compared literally to bare addresses, and exact replay fingerprints
are unchanged. Bounded raw receipts and existing historical checkpoints stay intact.

Contradictory current status follows the source-error path: liveness becomes unknown,
no downstream output/Task reads are authorized, and stage progression is blocked.
Known identities and prior outcome/custody/release are not overwritten from that
receipt. Valid immutable historical report/checkpoint data remains retrievable even
then, but is **not** proof of current release. A retained checkpoint need not be
reauthenticated against expired or contradictory transient status to preserve history.

Dispatch-bearing legacy/synthetic results remain supported as direct exact Task /
Dispatch claims. Any explicit `reportedBy` or `completedBy` must also agree with a
known session; a present null/empty/foreign `dispatchId` never takes the native
session-only path. Missing, prior-attempt or contradictory attribution is incomplete.

For a validated session-only result, the capture wrapper adds
`evidence.report.attribution = { source: "adapter-native-task-session", dispatchId,
taskId, sessionHandle }`. This is an **adapter-owned checkpoint**, not a native
receipt, mutation ID, signature or resource-ownership claim. The raw Task row/result
stays unchanged in `value` when it fits; no `dispatchId` is inserted into native
report JSON. The checkpoint survives source expiry alongside the immutable capture
and must still match the saved identities and raw reporter/completer. Its maximum
size is 1 KiB; fresh captures reserve that space from the report payload budget.
Migrated snapshots retain their already-bounded raw payload plus that checkpoint.
Clipped data remains `text` with incomplete/truncated markers, never accepted by
smoke merely because attribution exists. An old incomplete observation/capture may
be superseded by a genuinely validated intact capture on reconciliation, without
changing parameters or replaying start; retrieval alone does not flip completeness.
The smoke uses this same attribution validator plus its complete successful marker,
release/liveness and same-checkout/fresh-session conditions. No gate auto-releases
or starts another stage during ordinary reconciliation.

## Durable replay, recovery and deletion

The ledger is `$XDG_STATE_HOME/pi-subagents/orca/` (default
`~/.local/state/pi-subagents/orca/`), independent of Pi's potentially temporary
per-session agent directory. Keep any XDG state-home override on durable user storage,
not a checkout or temporary directory. Relative XDG paths are ignored.
Private request directories are keyed by a SHA-256 of the logical ID. Execution
parameters are compared with a canonical SHA-256 fingerprint; routing origin is
captured separately, so restarting in a different chat does not redirect old results.

Exclusive request-directory reservation precedes native mutation. Same ID and same
parameters retrieves the original attempt, including completed results/tombstones;
changed parameters reject. An interrupted empty reservation stays unresolved. A
lost response does not permit relaunch. Initial concise native receipts may omit a
mutation ID entirely. Generic envelope/read IDs and Task/Dispatch/Run IDs are **not**
mutation IDs. If the Dispatch is unknown, available request-show evidence is preserved;
absent/pending/missing records never prove that nothing executed. Such requests require
explicit supported native reconciliation by the originating orchestrator, not guesses.

Tracked requests reconcile on explicitly configured Orca startup, and on subsequent
originating turns after per-call opt-in. Explicit status/result/reconcile is available
for recovery when the default backend is different. There is no polling daemon and
no automatic relaunch or stage progression. Orca's native worker_done wakes its
origin immediately; the next originating turn captures available bounded evidence.
A permanently unavailable origin cannot trigger extension capture by itself: use
explicit recovery before native evidence retention expires. No indefinite native
transcript/receipt retention is promised.

Evidence per field is byte-bounded (normally 24 KiB; reports 16 KiB; workspace 8 KiB;
error/notification diagnostics 4 KiB), with a fixed set of snapshots and lifecycle
operations. Separate immutable capture slots retain the first valid output at each
quality tier (in-progress partial, terminal partial, terminal complete), and the
first exact accepted report at each clipping tier. Reads prefer the best surviving
tier; weaker/error/foreign refreshes and stale status writers cannot erase it.
Existing valid pre-capture snapshots are retained before refresh. This is a fixed
bounded set, not an accumulating transcript history. Worker output reads at most 40 native rows/messages, may start at the
beginning of the source, and is not a full transcript or guaranteed final-answer tail.
Native source warnings/cursors and local clipping mark incompleteness. Full transcript
capture is not enabled. **Bounded capture is not secret redaction.**

Atomic private writes and independent snapshots preserve surviving recovery data on
failure. Failed persistence throws and blocks automatic notification/handoff. Notification
reservation is saved before sending: response loss leaves unknown delivery and does
not automatically resend, avoiding duplicate wakes. Missing stored origins remain
pending/retrievable; another chat is never guessed. Native CLI custody failures remain
visible and may require the actual coordinator's supported recovery decision.

No automatic age pruning is used. Ordinary snapshots, captures, reservations and
private temporary files are published inside a per-request `evidence/` directory.
Old flat-layout evidence remains readable and its reservations still suppress
native effects; new ordinary writes use the fenced directory, never the flat path.
`deleteEvidence` writes a durable minimal tombstone first, removes the ordinary
directory and replaces that path with a permanent empty regular file before
returning success. Directory-only removal never unlinks an existing fence, even
for overlapping deletions. Delayed publishers cannot create temporary files or
rename/link results through that file, regardless of whether they survive to run
a postcheck. A racing nonempty directory or filesystem error blocks deletion
completion; the tombstone already hides evidence/blocks handoff, and a later
explicit deletion can finish the local cleanup. The fence is never removed or
recreated by ordinary writers. This is a filesystem publication boundary for this
adapter, not a fence against old-version/external software writing arbitrary paths. The tombstone retains request ID,
fingerprint and exact recovery identities/state, not task/output/origin. Minimal
identity-only recovery fragments are retained alongside it: a late native start or
stop/release receipt can add exact recovery IDs even if deletion raced the call,
without restoring deleted evidence or inferring its outcome. `get`/replay merge these
fragments into live records or the tombstone; ordinary evidence handoff remains
blocked after deletion. Replay cannot
execute again, even after deletion. This does not delete Orca's own transcripts or
resources, revoke credentials, or securely erase prior filesystem backups. Do not
manually delete tombstones to obtain a rerun; use a new explicitly approved request ID.

Duplicate suppression is limited to this adapter's logical request/operation IDs and
ledger. It is not checkout writer exclusion, an OS sandbox, or prevention of direct
Orca/other-agent writes. The orchestrator serializes writers, examines uncertainty and
release receipts, gates verification/shipping, and separately authorizes final Orca
workspace cleanup. Extension readiness is separate from live acceptance, installation,
publication and the separately maintained custom-workflow skill.

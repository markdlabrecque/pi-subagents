# Coordinator-only native smoke (prepared, NOT authorized to execute)

The implementation's unit/fake-CLI tests are **not live native acceptance**.
`scripts/orca-native-smoke.mjs` is a bounded executable procedure, not an installer
and not a live test that runs in the commit suite. Its pure request/stage-gate
helpers and the adapter's fake boundaries are unit-tested without live-mode calls. Preparing/checking the script is
authorized. Running its live steps, creating assignments or allocating another
checkout still needs separate scoped authorization from the owner/coordinator.

## Scope to authorize first

- Run from the **actual originating Orca coordinator**, bound to a native Run, not
  this dispatched implementation worker. Do not forge `--from` to evade authority.
- Exactly one disposable Orca-created child ticket checkout in an explicitly named
  repo/base; exactly two sequential owned **Pi** sessions in that same exact checkout.
  The single new allocation explicitly forwards native `--setup skip`; repo setup
  hooks must not run beside/before the worker under this no-install/config scope.
  Ordinary adapter allocations still use native defaults unless `orca.setup: "skip"`
  is explicitly requested. Setup is a creation option and is never sent on reuse.
- Native model `openai/gpt-6.1-sol`, effort high; ordinary native sign-in must already
  work. Do not read credentials/1Password, copy auth, switch models/agents, install
  this extension or edit live configuration to make the smoke work.
- Read exact status, bounded output, accepted Task reports, and supported stop/release
  receipts for only those two attempts. Retained/pending/unknown blocks progression.
- No source edits, commits, push, merge, deploy, user-resource deletion, raw signals,
  terminal operations, unrelated prototype cleanup, or automatic final checkout cleanup.
- Preserve the disposable checkout and evidence for review; final native cleanup has
  a separate authorization gate. This procedure never deletes a worktree.

## Preconditions and commands

Use Node with native TypeScript stripping (Node 22.18+; implementation verification
used Node 26). Run from this source checkout so the script imports local adapter code
without installing it. `--help` is safe and makes no Orca calls:

```sh
node scripts/orca-native-smoke.mjs --help
```

After—not before—separate scoped live authorization, choose a never-used key. Substitute
the explicitly authorized repo selector and branch. The script refuses without the
`--authorize-live` acknowledgement and a real coordinator-bound `run-current` result.
A flag is an acknowledgement, **not** authorization in itself.

```sh
KEY=issue15-owned-smoke-UNIQUE
REPO=id:AUTHORIZED_ORCA_REPO_ID

node scripts/orca-native-smoke.mjs start --authorize-live --key "$KEY" --repo "$REPO" --base develop
```

Record the exact returned request/Task/Dispatch/Run/workspace/session identities.
The first request uses `new-child` with explicit `setup: "skip"`. Record the returned
native setup/effects receipt; any unexpected setup effects are a blocker, not an
invitation to retry or undo them. No terminal is created or adopted by the adapter.
End the coordinator turn so native worker_done can arrive. Do not poll in a loop.
On that native wake, inspect:

```sh
node scripts/orca-native-smoke.mjs status --authorize-live --key "$KEY" --stage 1
```

Require an accepted native successful Task report attributed to the exact Dispatch /
Task / session and `NATIVE_ORCA_STAGE_1_OK`, truthful assignment outcome, and complete
bounded evidence. The native result may omit `dispatchId`: the adapter and smoke share
[exact native Task/session attribution](orca-api.md#accepted-task-report-attribution),
using the supported launch/status tuple and exact `reportedBy` / `completedBy`, not
Task status or a guessed identity. An adapter-owned `attribution` checkpoint is not
an invented native report property. Foreign/contradictory identities, unverifiable
relations and incomplete/clipped captures still block this gate.
Do not infer completion from idle, ready, missing messages, or exit status zero.
Request stage release and inspect the exact receipt/projection:

```sh
node scripts/orca-native-smoke.mjs release --authorize-live --key "$KEY" --stage 1
```

Only a proven `released` projection permits stage 2. `retained`, `release_pending`,
`release_unknown`, absent report/identity or unavailable liveness is an explicit blocker,
not permission to force-close or allocate another checkout. A previously auto-released
worker may return `already_released`; confirm the projection separately. For uncertain
native recovery, follow its exact supported receipt with a new explicitly authorized
native request if required—do not blindly replay or invent `--retry-request` metadata.

```sh
node scripts/orca-native-smoke.mjs stage2 --authorize-live --key "$KEY"
```

Stage 2 uses the returned exact `identity:` selector with no creation/base/name flags.
Both stages must be tracked submissions with nonempty exact native Dispatch,
session, workspace ID and stable instance selector. Only then can stage 2 prove a
distinct session/Dispatch in the identical workspace/instance; missing values are
not evidence of distinctness. A lost stage-2 launch receipt with only the preflight
workspace remains unknown and stops here without retry or replacement, preserving
the ledger for explicit native recovery. End the turn for native worker_done, then inspect its accepted `NATIVE_ORCA_STAGE_2_OK` report:

```sh
node scripts/orca-native-smoke.mjs status --authorize-live --key "$KEY" --stage 2
node scripts/orca-native-smoke.mjs stop --authorize-live --key "$KEY" --stage 2
node scripts/orca-native-smoke.mjs release --authorize-live --key "$KEY" --stage 2
```

The explicit stop may be a no-op/refusal for an already settled/released worker. Keep
that **actual** receipt; it is not proof of live cancellation. To exercise live stop
rather than settled-worker stop, the owner must expressly include that scenario and
invoke the exact stage-2 stop while that worker is still active. Such a run cannot
also claim a successful normal stage-2 completion unless the accepted native report
actually exists. No extra replacement sessions are authorized by this procedure.

## Evidence and pass/fail record

The manifest and bounded adapter evidence are outside the checkout/tmp at
`$XDG_STATE_HOME/pi-subagents/native-smoke/<key>/` (default `~/.local/state/…`).
No full-transcript or secret-redaction promise is made. Capture command outputs in
that durable user-state location if the coordinator wants a separate command log.

Record:

1. Exact Orca allocation receipt and stable workspace selector; no focus switch.
2. Stage-1 accepted report/outcome plus exact release/liveness/custody projection.
3. Stage-2 distinct native Pi session/Dispatch, identical workspace identity, no new
   ticket checkout allocation; accepted report/outcome or the honest stop outcome.
4. Exact stop/release receipts and retained/pending/unknown facts separately.
5. Replay of the same logical request retrieves original state without launch;
   changed parameters reject; bounded source/truncation markers remain visible.
6. Checkout still exists, no old resources changed, no extension/config installation.
7. Remaining gaps (notably genuine live cancellation, restart timing, lost mutation
   receipt and unavailable native retention cases) rather than invented success.

If any step fails, retain evidence and checkout, report the exact blocker, and stop.
Do not weaken gates or authorize automatic cleanup. Live smoke success is separate
from no-mistakes review/verification, skill updates, publication, push and PR gates.

# Semantic agent activities (experimental)

The `feat/ovis-ui-activities` prototype emits complete activity snapshots on Pi's shared extension event bus:

```ts
pi.events.on("pi:activity/v1", activity => { /* opt-in observer */ });
```

This is an experimental producer contract for the proposed Ovis integration, not a released Ovis API. The upstream proposal is [Ovis issue 4385](https://github.com/devswha/ovis/issues/4385). The producer does not import Ovis, create sockets, persist activity entries, trigger model turns, or change the existing terminal widget. Without a listener there is no additional UI or durable recording.

## Record

`activity.ts` exports `AgentActivity` and `ACTIVITY_EVENT`. Each snapshot has:

- `version: 1`, `kind: "agent"`, `producer: "subagents"`.
- `sessionId`: the parent's Pi agent session ID, captured at dispatch. Never substitute the child's session or infer identity from a working directory.
- `id`: a fresh UUID **per dispatch**, including every workflow resume. The reusable workflow role ID is not the activity ID.
- `revision`: a positive, increasing integer for that dispatch. Receivers ignore stale/duplicate revisions and never reopen a terminal activity.
- `title`, `agent`, optional `model`: human-readable labels.
- `status`: `running`, `completed`, `failed`, or `cancelled`.
- `startedAt`, `updatedAt`, and terminal `endedAt`: ISO timestamps. The emitter clamps update times against a backwards clock adjustment.
- Running `progress.label`: initially preparation, then thinking or the active tool's **name only**. Tool arguments, stderr streams, reasoning, and intermediate assistant text are not progress payloads.
- Terminal `result`: final response, failure reason, or cancellation reason. Only the adapter chooses whether to persist or expose it.
- Optional `stats`: `turns`, `toolCalls`, and `tokens` (latest known context token count, not cumulative billed tokens). Unknown values are omitted; known zero remains zero.

Snapshots replace previous state; omitted optional fields clear that field. Unchanged updates are suppressed. Exactly one terminal snapshot is attempted, including setup/final-persistence failure and cancellation paths. Listener failures must never change child execution or its reported outcome. The event payload is detached from producer state so listeners cannot mutate later snapshots.

The producer bounds UTF-8 text bytes: title 240, agent 128, model 256, progress 512, result 16,000. Terminal control characters are removed; this is not a guarantee that task/result text contains no sensitive data. This content-bearing activity stream is separate from the existing **content-free** `subagents:metrics-*` events. Receivers still need runtime validation, their own bounds, and a secure transport.

## Ovis adapter boundary

The separate, explicitly loaded `ovis-ui` extension is being prototyped in the Ovis fork's `integrations/ovis-ui.ts`. It owns process/session binding, bridge permissions, bounded live state, and durable branch-aware lifecycle checkpoints. It must reject events whose captured `sessionId` is not current, including late asynchronous events after session replacement.

Start and terminal checkpoints should use `pi.appendEntry`, not `pi.sendMessage`: observation must not pollute model context or wake the parent. Frequent progress is memory-only. A recovered start without an observed terminal event means **lost/unknown**, never completed; `lost` is an adapter recovery state, not evidence of a producer outcome. Historical cards must follow the active Pi transcript branch.

No installed extension, Ovis runtime, or default configuration is changed by this branch. Load an experimental producer and adapter explicitly in an isolated test Pi instance after building the matching Ovis branch. Stock Ovis does not understand these events. CI-specific activity payloads/cards are deferred; unknown kinds must not masquerade as agents.

## Verification

```sh
node --test tests/activity.test.mjs   # pure lifecycle contract tests, no Pi/bootstrap
node --test tests/*.test.mjs         # includes isolated stub-child dispatch integration
```

The lifecycle fixture exercises foreground, background, workflow, failed, cancelled and finalization-failed dispatches, verifies the captured parent session and unique IDs, and ensures tool arguments do not leak into progress. It also checks that content-bearing activity does not weaken the metrics stream's content-free guarantee.

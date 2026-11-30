import assert from "node:assert/strict";
import test from "node:test";
import { acceptedSmokeReport, startSmokeStageTwo } from "../scripts/orca-native-smoke-steps.mjs";

// Pure script control-flow checks with injected adapter results: no CLI, live-mode
// acknowledgement, filesystem, timers, workers or worktrees are involved.
const secondRequest = { requestId: "smoke-stage2", task: "stage 2", model: "openai/test", thinking: "high" };
function firstStage() {
  return { submission: "tracked", identity: { host: "local", dispatchId: "ctx_first", sessionHandle: "structworker_first", workspaceId: "repo::/ticket", workspaceSelector: "identity:exact-instance" },
    state: { assignment: "succeeded", release: "released", liveness: "exited" },
    evidence: { report: { truncated: false, incomplete: false, value: { result: JSON.stringify({ provenance: "worker_report", dispatchId: "ctx_first", outcome: "succeeded", body: "NATIVE_ORCA_STAGE_1_OK" }) } } } };
}
function secondStage() {
  return { submission: "tracked", identity: { ...firstStage().identity, dispatchId: "ctx_second", sessionHandle: "structworker_second" } };
}
function adapter(first = firstStage(), second = secondStage()) {
  const starts = [], reads = [];
  return { starts, reads, reconcile: async id => { reads.push(id); return first; }, start: async request => { starts.push(request); return second; } };
}

test("stage 2 proves tracked distinct native identities and exact checkout reuse without creation options", async () => {
  const f = adapter();
  const result = await startSmokeStageTwo(f, "smoke-stage1", secondRequest);
  assert.equal(result.identity.dispatchId, "ctx_second");
  assert.deepEqual(f.reads, ["smoke-stage1"]);
  assert.deepEqual(f.starts, [{ ...secondRequest, worktree: "identity:exact-instance" }]);
  for (const key of ["setup", "repo", "baseBranch", "name"]) assert.equal(f.starts[0][key], undefined);
});

for (const submission of ["unknown", "submitting", "rejected"]) test(`stage 2 stops on ${submission} submission after exact-workspace preflight, without retry`, async () => {
  const second = { submission, identity: { host: "local", workspaceId: "repo::/ticket", workspaceSelector: "identity:exact-instance" } };
  const f = adapter(firstStage(), second);
  await assert.rejects(startSmokeStageTwo(f, "smoke-stage1", secondRequest), /unproven.*do not retry/);
  assert.equal(f.starts.length, 1, "lost receipt does not authorize another start");
  assert.deepEqual(second.identity, { host: "local", workspaceId: "repo::/ticket", workspaceSelector: "identity:exact-instance" });
});

for (const field of ["dispatchId", "sessionHandle", "workspaceId", "workspaceSelector"]) for (const value of [undefined, "", " "]) {
  test(`stage 2 rejects ${field} identity ${JSON.stringify(value)} before accepting freshness`, async () => {
    const second = secondStage(); second.identity[field] = value;
    const f = adapter(firstStage(), second);
    await assert.rejects(startSmokeStageTwo(f, "smoke-stage1", secondRequest), /unproven/);
    assert.equal(f.starts.length, 1);
  });
}

for (const [field, value] of [["dispatchId", "ctx_first"], ["sessionHandle", "structworker_first"], ["workspaceId", "repo::/other"], ["workspaceSelector", "identity:other-instance"], ["host", "foreign"]]) {
  test(`stage 2 rejects conflicting ${field} without replacement`, async () => {
    const second = secondStage(); second.identity[field] = value;
    const f = adapter(firstStage(), second);
    await assert.rejects(startSmokeStageTwo(f, "smoke-stage1", secondRequest), /unproven/);
    assert.equal(f.starts.length, 1);
  });
}

for (const field of ["dispatchId", "sessionHandle", "workspaceId", "workspaceSelector"]) test(`missing first-stage ${field} prevents stage-2 submission`, async () => {
  const first = firstStage(); delete first.identity[field];
  const f = adapter(first);
  await assert.rejects(startSmokeStageTwo(f, "smoke-stage1", secondRequest), /Stage 1 needs/);
  assert.equal(f.starts.length, 0);
});

for (const [field, value] of [["release", "retained"], ["assignment", "in_progress"], ["liveness", undefined], ["liveness", "unknown"], ["liveness", "unverifiable"]]) {
  test(`unproven first-stage ${field}=${value} prevents stage-2 submission`, async () => {
    const first = firstStage(); first.state[field] = value;
    const f = adapter(first);
    await assert.rejects(startSmokeStageTwo(f, "smoke-stage1", secondRequest), /Stage 1 needs/);
    assert.equal(f.starts.length, 0);
  });
}

test("incomplete or foreign first-stage accepted report never authorizes a new session", async () => {
  for (const change of [e => { e.incomplete = true; }, e => { e.value.result = '{"provenance":"worker_report","dispatchId":"ctx_other","outcome":"succeeded","body":"NATIVE_ORCA_STAGE_1_OK"}'; }]) {
    const first = firstStage(); change(first.evidence.report);
    assert.equal(acceptedSmokeReport(first, 1), false);
    const f = adapter(first);
    await assert.rejects(startSmokeStageTwo(f, "smoke-stage1", secondRequest), /Stage 1 needs/);
    assert.equal(f.starts.length, 0);
  }
});

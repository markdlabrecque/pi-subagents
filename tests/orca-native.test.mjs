import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OrcaAdapter, acceptedTaskReport, boundEvidence, mapNativeState, orcaCLI, orcaExecutable, orcaStateRoot } from "../orca-transport.ts";
import { acceptedSmokeReport, smokeFirstRequest, startSmokeStageTwo } from "../scripts/orca-native-smoke-steps.mjs";
import { nativeReportRecord, nativeStatusReceipt, nativeTaskRow } from "./fixtures/orca-native-report.mjs";
import { nativeControlReceipt } from "./fixtures/orca-native-control.mjs";

const request = { requestId: "ticket-stage-1", task: "Implement the ticket", origin: "orca_session_id:original", model: "openai/test", thinking: "high", worktree: "new-child", repo: "id:repo", baseBranch: "develop", workflowId: "ticket", agentId: "implementation" };
const workspace = { ok: true, result: { worktree: { id: "repo::/ticket", hostId: "local", identity: { key: "exact-ticket-instance" } } } };
function receipt(outcome = "in_progress", releaseState = "not_requested") {
  return { id: "launch-envelope", ok: true, _meta: { runtimeId: "runtime" }, result: {
    requestId: "native-request",
    dispatch: { id: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", assigneeHandle: "structworker_stage1" },
    worker: { dispatchId: "ctx_stage1", worktreeId: "repo::/ticket", agentTerminalHandle: "structworker_stage1", state: "ready" },
    projection: { dispatchId: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", host: { id: "local" }, workspace: { id: "repo::/ticket" },
      outcome, liveness: { verdict: "live" }, resource: { state: "owned", releaseState } },
  } };
}
function deferred() {
  let resolve; const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(t, handler) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-native-orca-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const cli = async (args, input) => {
    calls.push({ args, input });
    if (handler) { const result = await handler(args, input); if (result !== undefined) return result; }
    if (args[0] === "worktree") return workspace;
    if (args[1] === "worker-start" || args[1] === "worker-show") return receipt();
    if (args[1] === "worker-read") return { ok: true, result: { dispatchId: "ctx_stage1", transcript: { messages: [{ role: "assistant", blocks: [{ type: "text", text: "partial output" }] }], limited: true } } };
    if (args[1] === "task-list") return { ok: true, result: { tasks: [{ id: "task_stage1", result: JSON.stringify({ provenance: "worker_report", outcome: "succeeded", body: "done", dispatchId: "ctx_stage1" }) }] } };
    return { id: "native-operation", ok: true, result: { state: "retained", processAction: "none" } };
  };
  return { root, calls, cli, adapter: new OrcaAdapter(root, cli) };
}

test("executable selection is stable and never invokes the Linux screen reader", () => {
  assert.equal(orcaExecutable({}, "linux"), "orca-ide");
  assert.equal(orcaExecutable({ ORCA_DEV_REPO_ROOT: "/dev" }, "linux"), "orca-dev");
  assert.equal(orcaExecutable({ ORCA_CLI_COMMAND: "/broken", ORCA_DEV_REPO_ROOT: "/dev" }, "linux"), "/broken");
});

test("durable root is independent of temporary Pi agent directories and honors absolute XDG state", () => {
  assert.equal(orcaStateRoot({ PI_CODING_AGENT_DIR: "/tmp/pi-session" }, "/home/test"), "/home/test/.local/state/pi-subagents/orca");
  assert.equal(orcaStateRoot({ XDG_STATE_HOME: "/durable/state" }, "/home/test"), "/durable/state/pi-subagents/orca");
  assert.equal(orcaStateRoot({ XDG_STATE_HOME: "relative" }, "/home/test"), "/home/test/.local/state/pi-subagents/orca");
});

test("native launch submits task exactly once and preserves native background/session identities", async t => {
  const f = await fixture(t);
  const record = await f.adapter.start(request);
  assert.equal(record.submission, "tracked");
  assert.deepEqual(record.identity, { dispatchId: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", host: "local", workspaceId: "repo::/ticket", workspaceSelector: "identity:exact-ticket-instance", sessionHandle: "structworker_stage1", nativeRequestId: "native-request", launchReceiptId: "launch-envelope", runtimeId: "runtime" });
  const [{ args, input }] = f.calls;
  assert.equal(input, request.task);
  assert.deepEqual(args, ["orchestration", "worker-start", "--agent", "pi", "--spec-file", "-", "--from", request.origin, "--worktree", "new-child", "--repo", "id:repo", "--base-branch", "develop", "--model", "openai/test", "--effort", "high"]);
  assert.ok(!args.includes("--terminal") && !args.includes("--focus"));
  assert.ok(!args.includes(request.task));
  assert.deepEqual(record.state, { assignment: "in_progress", liveness: "live", custody: "owned", release: "not_requested", resultAvailability: "pending" });
});

test("observed concise native launch shape preserves workspace/structured handle without fabricating request identity", async t => {
  // Shape observed from the real coordinator's launch receipt (values anonymized).
  const concise = { ok: true, result: { dispatchId: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", state: "ready", agent: "pi", model: "openai/test", effort: "high", mode: "structured", terminal: "structworker_stage1", workspace: "repo::/ticket", next: "Orca wakes you when workers report; end your turn when you're done." } };
  const f = await fixture(t, args => args[1] === "worker-start" ? concise : undefined);
  const record = await f.adapter.start(request);
  assert.equal(record.identity.workspaceId, "repo::/ticket");
  assert.equal(record.identity.sessionHandle, "structworker_stage1");
  assert.equal(record.identity.nativeRequestId, undefined);
  assert.equal(record.state.assignment, "unknown", "ready is not accepted completion");
  const reconciled = await f.adapter.reconcile(request.requestId);
  assert.equal(reconciled.identity.nativeRequestId, undefined, "read request IDs must never become original mutation IDs");
  assert.equal(reconciled.state.assignment, "in_progress");
});

for (const source of ["concise-start", "full-status"]) for (const outcome of ["succeeded", "failed"]) test(`native ${outcome} Task reporter binds through exact ${source} tuple without inventing report fields`, () => {
  const record = nativeReportRecord(); record.state.assignment = outcome;
  record.evidence.report.value = nativeTaskRow(record.identity, { outcome });
  const raw = structuredClone(record.evidence.report.value);
  if (source === "full-status") {
    delete record.evidence.start;
    record.evidence.status = boundEvidence({ ok: true, result: { dispatch: {
      id: record.identity.dispatchId, taskId: record.identity.taskId, assigneeHandle: record.identity.sessionHandle,
    } } });
  }
  assert.equal(acceptedTaskReport(record, record.evidence.report), true);
  assert.deepEqual(record.evidence.report.value, raw);
  assert.equal(Object.hasOwn(JSON.parse(raw.result), "dispatchId"), false);
});

for (const [name, change] of [
  ["prior reporter", r => { r.evidence.report.value = nativeTaskRow(r.identity, { reportedBy: "structworker_prior" }); }],
  ["foreign completer", r => { r.evidence.report.value = nativeTaskRow(r.identity, { completedBy: "structworker_foreign" }); }],
  ["prior result", r => { r.evidence.report.value = nativeTaskRow(r.identity, { reportedBy: "structworker_prior", completedBy: "structworker_prior" }); }],
  ["foreign explicit Dispatch", r => { r.evidence.report.value = nativeTaskRow(r.identity, { dispatchId: "ctx_foreign" }); }],
  ["null explicit Dispatch", r => { r.evidence.report.value = nativeTaskRow(r.identity, { dispatchId: null }); }],
  ["matching Dispatch but foreign session", r => { r.evidence.report.value = nativeTaskRow(r.identity, { dispatchId: r.identity.dispatchId, reportedBy: "structworker_prior" }); }],
  ["matching Dispatch but foreign completedBy", r => { r.evidence.report.value = nativeTaskRow(r.identity, { dispatchId: r.identity.dispatchId, completedBy: "structworker_prior" }); }],
  ["missing reporter", r => { r.evidence.report.value = nativeTaskRow(r.identity, { reportedBy: undefined }); }],
  ["missing completer", r => { r.evidence.report.value = nativeTaskRow(r.identity, { completedBy: undefined }); }],
  ["unknown session", r => { delete r.identity.sessionHandle; }],
  ["identity without native relation", r => { delete r.evidence.start; }],
  ["clipped native relation", r => { r.evidence.start.truncated = true; }],
  ["incomplete native relation", r => { r.evidence.start.incomplete = true; }],
  ["foreign Task", r => { r.evidence.report.value.id = "task_foreign"; }],
  ["unknown Task", r => { delete r.identity.taskId; }],
  ["foreign Run", r => { r.evidence.report.value.run_id = "run_foreign"; }],
  ["outcome mismatch", r => { r.evidence.report.value = nativeTaskRow(r.identity, { outcome: "failed" }); }],
  ["wrong provenance", r => { r.evidence.report.value = nativeTaskRow(r.identity, { provenance: "terminal_text" }); }],
  ["blank body", r => { r.evidence.report.value = nativeTaskRow(r.identity, { body: " " }); }],
  ["invalid result JSON", r => { r.evidence.report.value.result = "{"; }],
  ["contradictory projection Dispatch", r => { r.evidence.start.value.result.projection = { dispatchId: "ctx_foreign" }; }],
  ["contradictory native session", r => { r.evidence.start.value.result.worker = { agentTerminalHandle: "structworker_prior" }; }],
  ["foreign adapter attribution", r => { r.evidence.report.attribution = { source: "adapter-native-task-session", ...r.identity, dispatchId: "ctx_foreign" }; }],
]) test(`native accepted report rejects ${name}`, () => {
  const record = nativeReportRecord(); change(record);
  assert.equal(acceptedTaskReport(record, record.evidence.report), false);
});

function statusWithClaim(identity, claim, value) {
  const reply = nativeStatusReceipt(identity), keys = claim.split(".");
  let parent = reply.result;
  for (const key of keys.slice(0, -1)) parent = parent[key] ??= {};
  parent[keys.at(-1)] = value;
  return reply;
}

const hostConflicts = ["foreign-host", "", " ", 0, false, [], {}].map(value => ["projection.host.id", value]);
const tupleConflicts = [
  ["dispatch.id", "ctx_foreign"], ["worker.dispatchId", "ctx_foreign"],
  ["projection.dispatchId", "ctx_foreign"], ["projection.id", "ctx_foreign"], ["dispatchId", "ctx_foreign"],
  ["dispatch.taskId", "task_foreign"], ["dispatch.task_id", "task_foreign"], ["projection.taskId", "task_foreign"],
  ["taskId", "task_foreign"], ["task.id", "task_foreign"],
  ["dispatch.runId", "run_foreign"], ["projection.runId", "run_foreign"], ["runId", "run_foreign"], ["run.id", "run_foreign"],
  ["worker.agentTerminalHandle", "structworker_foreign"], ["dispatch.assigneeHandle", "structworker_foreign"], ["terminal", "structworker_foreign"],
];
for (const [claim, value] of [...tupleConflicts, ...hostConflicts]) test(`fresh native attribution rejects conflicting ${claim}=${JSON.stringify(value)} even with an intact launch tuple`, () => {
  const record = nativeReportRecord();
  record.evidence.status = boundEvidence(statusWithClaim(record.identity, claim, value));
  const before = structuredClone(record);
  assert.equal(acceptedTaskReport(record, record.evidence.report), false);
  assert.deepEqual(record, before, "pure validation never changes raw receipts or identities");
});

for (const [name, change] of [
  ["all supported full claims", () => {}],
  ["no optional projection", r => { delete r.result.projection; }],
  ["null optional aliases", r => { r.result.dispatch.task_id = null; r.result.projection.runId = null; r.result.worker.agentTerminalHandle = null; }],
  ["no Run aliases", r => { delete r.result.dispatch.runId; delete r.result.projection.runId; }],
]) test(`native tuple remains compatible with ${name}`, () => {
  const record = nativeReportRecord(); delete record.evidence.start;
  const reply = nativeStatusReceipt(record.identity); change(reply);
  record.evidence.status = boundEvidence(reply);
  assert.equal(acceptedTaskReport(record, record.evidence.report), true);
});

for (const [claim, value] of [["projection.dispatchId", "ctx_foreign"], ["projection.workspace.id", "repo::/other-ticket"]])
test(`foreign ${claim} cannot authorize stage 2 using a genuine retained report/checkpoint after restart`, async t => {
  let contradictory = false, identity;
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") {
      const reply = contradictory ? statusWithClaim(identity, claim, value) : nativeStatusReceipt(identity);
      if (contradictory) {
        reply.result.projection.liveness.verdict = "exited";
        reply.result.projection.resource = { state: "released", releaseState: "released" };
      }
      return reply;
    }
    if (args[1] === "task-list") return { ok: true, result: { tasks: [nativeTaskRow(identity, { body: "NATIVE_ORCA_STAGE_1_OK" })] } };
  });
  identity = (await f.adapter.start(request)).identity;
  const first = await f.adapter.reconcile(request.requestId);
  assert.equal(first.evidence.report.incomplete, false); assert.equal(first.evidence.report.attribution.source, "adapter-native-task-session");
  assert.equal(acceptedSmokeReport(first, 1), true); assert.equal(first.state.release, "not_requested");
  const raw = structuredClone(first.evidence.report), restarted = new OrcaAdapter(f.root, f.cli);
  contradictory = true;
  const rejected = await restarted.reconcile(request.requestId);
  assert.deepEqual(rejected.identity, first.identity);
  assert.deepEqual(rejected.state, { ...first.state, liveness: "unknown" });
  assert.equal(rejected.observations.error.value.source, "status");
  assert.equal(claim.split(".").reduce((r, key) => r[key], rejected.evidence.status.value.result), value, "raw contradictory source is retained, not rewritten");
  assert.deepEqual(rejected.evidence.report, raw); assert.equal(acceptedSmokeReport(rejected, 1), true, "historical report remains valid, but is not current release proof");
  await assert.rejects(startSmokeStageTwo(restarted, request.requestId, { requestId: "ticket-stage-2", task: "Review same checkout", origin: request.origin }), /Stage 1 needs/);
  const persisted = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
  assert.deepEqual(persisted.identity, first.identity); assert.deepEqual(persisted.evidence.report, raw);
  assert.equal(persisted.state.liveness, "unknown"); assert.equal(persisted.state.release, "not_requested");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1, "ZERO second starts");
  assert.equal(f.calls.filter(c => c.args[1] === "task-list").length, 1, "contradictory status blocks downstream Task reads");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-read").length, 1);
  for (const action of ["stop", "release"]) {
    await restarted.control(request.requestId, action);
    await restarted.control(request.requestId, action);
    const calls = f.calls.filter(c => c.args[1] === `worker-${action}`);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args.slice(2), ["--dispatch", first.identity.dispatchId], "saved Dispatch remains the control target");
  }
});

const workspaceClaims = ["worker.worktreeId", "projection.workspace.id", "worktree.id", "workspace"];
const workspaceIdentity = { dispatchId: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", sessionHandle: "structworker_stage1", workspaceId: "repo::/ticket" };

const identityConflicts = [
  ...tupleConflicts,
  ...workspaceClaims.map(claim => [claim, "repo::/other-ticket"]),
  ...hostConflicts,
  ...["", " ", 0, false].map(value => ["dispatchId", value]),
];
for (const [claim, value] of identityConflicts) {
  test(`start mutation recovery rejects contradictory ${claim}=${JSON.stringify(value)} before downstream lookup`, async t => {
    const raw = receipt();
    const keys = claim.split("."); let parent = raw.result;
    for (const key of keys.slice(0, -1)) parent = parent[key] ??= {};
    parent[keys.at(-1)] = value;
    const f = await fixture(t, args => args[1] === "worker-start" ? raw : undefined);
    const parameters = { ...request, worktree: "id:repo::/ticket", repo: undefined, baseBranch: undefined };
    const rejected = await f.adapter.start(parameters);
    assert.equal(rejected.submission, "unknown");
    assert.deepEqual(rejected.evidence.start.value, raw);
    assert.equal(rejected.identity.nativeRequestId, undefined);
    assert.equal(rejected.identity.dispatchId, undefined);
    const restarted = new OrcaAdapter(f.root, f.cli);
    const reconciled = await restarted.reconcile(request.requestId);
    assert.equal(reconciled.identity.nativeRequestId, undefined);
    await restarted.start(parameters);
    assert.equal(f.calls.filter(c => c.args[1] === "request-show").length, 0);
    assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
    assert.equal(f.calls.filter(c => ["worker-show", "worker-read", "task-list"].includes(c.args[1])).length, 0);
  });

  for (const action of ["stop", "release"]) test(`${action} mutation recovery rejects foreign ${claim}=${JSON.stringify(value)} without losing raw evidence`, async t => {
    const raw = nativeControlReceipt(action, { state: "retained" });
    const keys = claim.split("."); let parent = raw.result;
    for (const key of keys.slice(0, -1)) parent = parent[key] ??= {};
    parent[keys.at(-1)] = value;
    const f = await fixture(t, args => args[1] === `worker-${action}` ? raw : undefined);
    const before = await f.adapter.start(request);
    const saved = await f.adapter.control(request.requestId, action);
    assert.equal(saved.operations[action].state, "unknown");
    assert.equal(saved.operations[action].nativeRequestId, undefined);
    assert.deepEqual(saved.operations[action].receipt.value, raw);
    assert.deepEqual(saved.identity, before.identity);
    assert.deepEqual(saved.state, before.state);
    const restarted = new OrcaAdapter(f.root, f.cli);
    assert.equal((await restarted.get(request.requestId)).operations[action].nativeRequestId, undefined);
    await restarted.control(request.requestId, action);
    const calls = f.calls.filter(c => c.args[1] === `worker-${action}`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.at(-1), before.identity.dispatchId);
    const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"));
    for (const name of await readdir(dir)) if (name.startsWith("recovery-")) {
      const recovery = JSON.parse(await readFile(path.join(dir, name), "utf8"));
      assert.equal(recovery.operations[action], undefined);
    }
  });
}

function outputWithClaim(claim, value) {
  const reply = statusWithClaim(workspaceIdentity, claim, value);
  reply.result.transcript = { messages: [{ text: "synthetic bounded output" }], limited: false };
  return reply;
}

for (const [claim, value] of identityConflicts) {
  test(`output identity rejects fresh ${claim}=${JSON.stringify(value)} while preserving independent Task retrieval`, async t => {
    const raw = outputWithClaim(claim, value);
    let reports = false;
    const f = await fixture(t, args => {
      if (args[1] === "worker-show") return receipt("succeeded");
      if (args[1] === "worker-read") return raw;
      if (args[1] === "task-list" && !reports) return { ok: true, result: { tasks: [] } };
    });
    const before = await f.adapter.start(request);
    const rejected = await f.adapter.reconcile(request.requestId);
    assert.deepEqual(rejected.observations.output.value, raw);
    assert.equal(rejected.observations.output.incomplete, true);
    assert.equal(rejected.evidence.output.incomplete, true);
    assert.equal(rejected.state.resultAvailability, "unavailable");
    assert.equal(rejected.state.liveness, "live");
    assert.deepEqual(rejected.identity, before.identity);
    const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"), "evidence");
    assert.equal((await readdir(dir)).some(name => name.startsWith("capture-output-")), false);
    reports = true;
    const restarted = new OrcaAdapter(f.root, f.cli);
    const captured = await restarted.reconcile(request.requestId);
    assert.equal(captured.evidence.report.incomplete, false);
    assert.equal(captured.state.resultAvailability, "available");
    assert.deepEqual(captured.evidence.output, rejected.evidence.output);
    assert.equal((await readdir(dir)).some(name => name.startsWith("capture-output-")), false);
    assert.equal(f.calls.filter(c => c.args[1] === "task-list").length, 2);
    assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  });

  test(`output identity rejects snapshot promotion for ${claim}=${JSON.stringify(value)}`, async t => {
    const raw = outputWithClaim(claim, value);
    const f = await fixture(t, args => {
      if (args[1] === "worker-show") return receipt("succeeded");
      if (args[1] === "worker-read") return { ok: false, error: { code: "synthetic_source_expired" } };
      if (args[1] === "task-list") return { ok: true, result: { tasks: [] } };
    });
    const snapshot = await f.adapter.start(request);
    snapshot.state.assignment = "succeeded";
    snapshot.evidence.output = boundEvidence(raw);
    const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"), "evidence");
    await writeFile(path.join(dir, "status.json"), JSON.stringify(snapshot));
    const saved = await new OrcaAdapter(f.root, f.cli).reconcile(request.requestId);
    assert.equal((await readdir(dir)).some(name => name.startsWith("capture-output-")), false);
    assert.deepEqual(saved.evidence.output, snapshot.evidence.output, "historical snapshot stays immutable rather than becoming a validated capture");
    assert.equal(saved.observations.output.incomplete, true);
    assert.equal(saved.state.resultAvailability, "unavailable");
  });
}

for (const [claim, value] of hostConflicts) test(`status rejects nonlocal host ${JSON.stringify(value)} before downstream reads`, async t => {
  const f = await fixture(t, args => args[1] === "worker-show" ? statusWithClaim(workspaceIdentity, claim, value) : undefined);
  const before = await f.adapter.start(request);
  const saved = await f.adapter.reconcile(request.requestId);
  assert.deepEqual(saved.identity, before.identity);
  assert.deepEqual(saved.state, { ...before.state, liveness: "unknown" });
  assert.deepEqual(saved.observations.status.value.result.projection.host.id, value);
  assert.equal(saved.observations.error.value.source, "status");
  assert.equal(f.calls.filter(c => ["worker-read", "task-list"].includes(c.args[1])).length, 0);
});

for (const shape of ["absent", "null", "matching"]) test(`output identity accepts ${shape} optional claims`, async t => {
  let raw;
  if (shape === "absent") raw = { ok: true, result: {} };
  else {
    raw = outputWithClaim("projection.host.id", shape === "null" ? null : "local");
    if (shape === "null") {
      for (const [claim] of identityConflicts) {
        const keys = claim.split("."); let parent = raw.result;
        for (const key of keys.slice(0, -1)) parent = parent[key] ??= {};
        parent[keys.at(-1)] = null;
      }
    }
  }
  raw.result.transcript = { messages: [{ text: "synthetic final output" }], limited: false };
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") return receipt("succeeded");
    if (args[1] === "worker-read") return raw;
  });
  await f.adapter.start(request);
  const first = await f.adapter.reconcile(request.requestId);
  assert.equal(first.evidence.output.incomplete, false);
  assert.deepEqual(first.evidence.output.value, raw);
  const historical = structuredClone(first.evidence.output), report = structuredClone(first.evidence.report);
  const restarted = new OrcaAdapter(f.root, async args => {
    if (args[1] === "worker-show") return receipt("succeeded");
    if (args[1] === "worker-read") return outputWithClaim("projection.host.id", false);
    if (args[1] === "task-list") return { ok: true, result: { tasks: [] } };
    throw Error("unexpected native command");
  });
  const refreshed = await restarted.reconcile(request.requestId);
  assert.deepEqual(refreshed.evidence.output, historical);
  assert.deepEqual(refreshed.evidence.report, report);
  assert.equal(refreshed.observations.output.incomplete, true);
  assert.equal(refreshed.state.resultAvailability, "available");
});

for (const source of ["start", "status"]) for (const known of [false, true]) for (const claim of workspaceClaims)
test(`workspace consistency rejects fresh ${source} attribution: ${claim}, saved address ${known}`, () => {
  const record = nativeReportRecord();
  if (known) record.identity.workspaceId = workspaceIdentity.workspaceId;
  record.evidence[source] = boundEvidence(statusWithClaim({ ...record.identity, workspaceId: workspaceIdentity.workspaceId }, claim, "repo::/other-ticket"));
  const before = structuredClone(record);
  assert.equal(acceptedTaskReport(record, record.evidence.report), false);
  assert.deepEqual(record, before, "fresh validation does not rewrite native receipts or learn identities");
});

for (const claim of workspaceClaims.slice(1)) for (const foreign of ["other-repo::/ticket", "repo::/other-ticket"]) {
  for (const reuse of [false, true]) test(`workspace consistency rejects launch ${claim}=${foreign}, preflight ${reuse}`, async t => {
    const reply = statusWithClaim(workspaceIdentity, claim, foreign);
    reply.result.projection.resource = { state: "released", releaseState: "released" };
    const f = await fixture(t, args => args[1] === "worker-start" ? reply : undefined);
    const parameters = reuse ? { ...request, worktree: `id:${workspaceIdentity.workspaceId}`, repo: undefined, baseBranch: undefined } : request;
    const rejected = await f.adapter.start(parameters);
    assert.equal(rejected.submission, "unknown"); assert.match(rejected.diagnostic, /workspaceId/);
    for (const key of ["dispatchId", "taskId", "runId", "sessionHandle", "runtimeId"]) assert.equal(rejected.identity[key], undefined, `no partial ${key} learning`);
    assert.equal(rejected.identity.workspaceId, reuse ? workspaceIdentity.workspaceId : undefined);
    assert.deepEqual(rejected.state, mapNativeState(undefined), "contradictory launch supplies no projection evidence");
    assert.deepEqual(rejected.evidence.start.value, reply);
    const restarted = new OrcaAdapter(f.root, f.cli), calls = f.calls.length;
    assert.deepEqual(await restarted.get(request.requestId), rejected);
    assert.deepEqual(await restarted.start(parameters), rejected);
    assert.equal(f.calls.length, calls, "restart/replay cannot retry the reserved mutation");
    assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
    assert.equal(f.calls.filter(c => c.args[0] === "worktree").length, reuse ? 1 : 0, "rejected allocation does not resolve a learned winner");
  });
  for (const partial of [false, true]) test(`workspace consistency rejects current ${claim}=${foreign}, partial launch ${partial}`, async t => {
    const reply = statusWithClaim(workspaceIdentity, claim, foreign);
    reply.result.projection.liveness.verdict = "exited";
    reply.result.projection.resource = { state: "released", releaseState: "released" };
    const f = await fixture(t, args => {
      if (partial && args[1] === "worker-start") return { ok: true, result: { dispatchId: workspaceIdentity.dispatchId, terminal: workspaceIdentity.sessionHandle, workspace: workspaceIdentity.workspaceId } };
      if (args[1] === "worker-show") return reply;
    });
    const before = await f.adapter.start(request), rejected = await f.adapter.reconcile(request.requestId);
    assert.deepEqual(rejected.identity, before.identity, "no partial Task/Run or workspace learning");
    assert.deepEqual(rejected.state, { ...before.state, liveness: "unknown" });
    assert.equal(rejected.observations.error.value.source, "status"); assert.match(rejected.diagnostic, /workspaceId/);
    assert.deepEqual(rejected.observations.status.value, reply, "raw contradiction is retained unchanged");
    assert.equal(rejected.evidence.report, undefined);
    assert.equal(f.calls.filter(c => ["worker-read", "task-list"].includes(c.args[1])).length, 0);
    const restarted = new OrcaAdapter(f.root, f.cli), calls = f.calls.length;
    assert.deepEqual(await restarted.get(request.requestId), rejected);
    assert.deepEqual(await restarted.start(request), rejected);
    assert.equal(f.calls.length, calls, "logical replay is retrieval, not refresh or mutation");
  });
}

for (const [name, make] of [
  ...workspaceClaims.map(claim => [`only ${claim}`, identity => statusWithClaim({ ...identity, workspaceId: undefined }, claim, workspaceIdentity.workspaceId)]),
  ["absent aliases", identity => nativeStatusReceipt({ ...identity, workspaceId: undefined })],
  ["null aliases", identity => { const r = nativeStatusReceipt(identity); r.result.worker.worktreeId = null; r.result.projection.workspace = { id: null }; r.result.worktree = { id: null }; r.result.workspace = null; return r; }],
  ["null containers", identity => { const r = nativeStatusReceipt(identity); r.result.worker.worktreeId = null; r.result.projection.workspace = null; r.result.worktree = null; r.result.workspace = null; return r; }],
  ["equal aliases and unrelated displays", identity => { const r = nativeStatusReceipt(identity); r.result.worktree = { id: identity.workspaceId, name: "another-name" }; r.result.workspace = identity.workspaceId; r.result.projection.workspace.displayName = "another-label"; r.result.worker.cwd = "/not-an-address-claim"; return r; }],
]) test(`workspace consistency accepts ${name}`, async t => {
  const f = await fixture(t, args => args[1] === "worker-show" ? make(workspaceIdentity) : undefined);
  await f.adapter.start(request); const accepted = await f.adapter.reconcile(request.requestId);
  assert.equal(accepted.diagnostic, undefined); assert.equal(accepted.state.assignment, "succeeded");
  assert.equal(accepted.identity.workspaceId, workspaceIdentity.workspaceId);
  assert.equal(accepted.identity.workspaceSelector, "identity:exact-ticket-instance");
  assert.equal(f.calls.filter(c => c.args[1] === "task-list").length, 1);
});

for (const selector of ["id:repo::/ticket", "folder:synthetic-ticket"]) test(`workspace consistency preserves canonical resolution and exact replay fingerprint: ${selector}`, async t => {
  const f = await fixture(t), parameters = { ...request, worktree: selector, repo: undefined, baseBranch: undefined };
  const accepted = await f.adapter.start(parameters);
  assert.equal(accepted.submission, "tracked"); assert.equal(accepted.identity.workspaceId, workspaceIdentity.workspaceId);
  assert.equal(accepted.identity.workspaceSelector, "identity:exact-ticket-instance");
  const launch = f.calls.find(c => c.args[1] === "worker-start");
  assert.equal(launch.args[launch.args.indexOf("--worktree") + 1], accepted.identity.workspaceSelector);
  const restarted = new OrcaAdapter(f.root, f.cli), calls = f.calls.length;
  assert.deepEqual(await restarted.start(parameters), accepted);
  await assert.rejects(restarted.start({ ...parameters, worktree: accepted.identity.workspaceSelector }), /different parameters/);
  assert.equal(f.calls.length, calls);
});

for (const partial of [false, true]) test(`foreign projection Run blocks first capture and atomic identity learning (partial launch: ${partial})`, async t => {
  const identity = { dispatchId: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", sessionHandle: "structworker_stage1" };
  const f = await fixture(t, args => {
    if (partial && args[1] === "worker-start") return { ok: true, result: { dispatchId: identity.dispatchId, terminal: identity.sessionHandle, workspace: "repo::/ticket" } };
    if (args[1] === "worker-show") return statusWithClaim(identity, "projection.runId", "run_foreign");
    if (args[1] === "task-list") return { ok: true, result: { tasks: [nativeTaskRow(identity)] } };
  });
  const before = await f.adapter.start(request), rejected = await f.adapter.reconcile(request.requestId);
  assert.deepEqual(rejected.identity, before.identity, "no newly learned Task/Run or changed exact identity leaks from rejected receipt");
  assert.deepEqual(rejected.state, { ...before.state, liveness: "unknown" });
  assert.equal(rejected.observations.error.value.source, "status");
  assert.equal(rejected.evidence.report, undefined); assert.equal(rejected.observations.report, undefined);
  assert.equal(f.calls.filter(c => ["worker-read", "task-list"].includes(c.args[1])).length, 0);
  const persisted = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
  assert.deepEqual(persisted.identity, before.identity); assert.equal(persisted.evidence.report, undefined);
});

test("native-shaped first report survives output rejection, restart and source expiry with labelled attribution and unchanged raw row", async t => {
  let expired = false;
  const identity = { dispatchId: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", sessionHandle: "structworker_stage1" }, row = nativeTaskRow(identity);
  const f = await fixture(t, args => {
    if (args[1] === "worker-start") return { ok: true, result: { dispatchId: identity.dispatchId, taskId: identity.taskId, runId: identity.runId, terminal: identity.sessionHandle, workspace: "repo::/ticket" } };
    if (args[1] === "worker-show") return expired ? { ok: false, error: { code: "source_expired" } } : receipt("succeeded");
    if (args[1] === "worker-read") throw Error("synthetic output transport unavailable");
    if (args[1] === "task-list") return { ok: true, result: { tasks: [row] } };
  });
  await f.adapter.start(request); const first = await f.adapter.reconcile(request.requestId);
  assert.equal(first.evidence.report.incomplete, false); assert.deepEqual(first.evidence.report.value, row);
  assert.deepEqual(first.evidence.report.attribution, { source: "adapter-native-task-session", dispatchId: identity.dispatchId, taskId: identity.taskId, sessionHandle: identity.sessionHandle });
  assert.equal(first.identity.nativeRequestId, undefined, "message ID is never a native mutation ID");
  assert.equal(first.observations.output.incomplete, true);
  expired = true;
  const restarted = new OrcaAdapter(f.root, f.cli), saved = await restarted.reconcile(request.requestId);
  assert.deepEqual(saved.evidence.report, first.evidence.report);
  delete saved.evidence.start; delete saved.evidence.status;
  assert.equal(acceptedTaskReport(saved, saved.evidence.report), true, "durable adapter checkpoint survives loss of transient tuple sources");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  assert.equal(f.calls.filter(c => c.args[1] === "task-list").length, 1);
});

test("old incomplete native report capture refreshes into genuine complete capture without changed parameters or replayed start", async t => {
  const row = nativeTaskRow({ dispatchId: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", sessionHandle: "structworker_stage1" });
  const f = await fixture(t, args => args[1] === "worker-show" ? receipt("succeeded") : args[1] === "task-list" ? { ok: true, result: { tasks: [row] } } : undefined);
  const old = await f.adapter.start(request);
  old.state.assignment = "succeeded"; old.evidence.status = boundEvidence(receipt("succeeded"));
  old.evidence.report = boundEvidence(row, 16 * 1024, true); old.observations.report = old.evidence.report;
  const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"), "evidence");
  await writeFile(path.join(dir, "status.json"), JSON.stringify(old));
  await writeFile(path.join(dir, "capture-report-0.json"), JSON.stringify(old.evidence.report));
  const restarted = new OrcaAdapter(f.root, f.cli);
  assert.equal((await restarted.start(request)).evidence.report.incomplete, true, "retrieval alone never rewrites completeness");
  const valid = await restarted.reconcile(request.requestId);
  assert.equal(valid.evidence.report.incomplete, false); assert.equal(valid.evidence.report.truncated, false);
  assert.deepEqual(valid.evidence.report.value, row); assert.equal(acceptedTaskReport(valid, valid.evidence.report), true);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("native report attribution cannot turn clipped capture into accepted completion; later intact source can improve it", async t => {
  let clipped = true;
  const identity = { dispatchId: "ctx_stage1", taskId: "task_stage1", runId: "run_ticket", sessionHandle: "structworker_stage1" };
  const f = await fixture(t, args => args[1] === "worker-show" ? receipt("succeeded") : args[1] === "task-list" ? { ok: true, result: { tasks: [nativeTaskRow(identity, { body: clipped ? "多".repeat(20000) : "intact report" })] } } : undefined);
  await f.adapter.start(request); const first = await f.adapter.reconcile(request.requestId);
  assert.equal(first.evidence.report.truncated, true); assert.equal(first.evidence.report.incomplete, true);
  assert.equal(acceptedTaskReport(first, first.evidence.report), false);
  clipped = false; const later = await f.adapter.reconcile(request.requestId);
  assert.equal(later.evidence.report.incomplete, false); assert.equal(acceptedTaskReport(later, later.evidence.report), true);
});

for (const conflict of ["assignee", "both"]) test(`native status ${conflict} session change blocks report-source lookup`, async t => {
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") {
      const reply = receipt("succeeded"); reply.result.dispatch.assigneeHandle = "structworker_foreign";
      if (conflict === "both") reply.result.worker.agentTerminalHandle = "structworker_foreign";
      return reply;
    }
  });
  await f.adapter.start(request); const saved = await f.adapter.reconcile(request.requestId);
  assert.equal(saved.state.liveness, "unknown"); assert.equal(saved.identity.sessionHandle, "structworker_stage1");
  assert.equal(saved.evidence.report, undefined); assert.equal(f.calls.filter(c => c.args[1] === "task-list").length, 0);
});

const runClaims = ["dispatch.runId", "run.id", "runId", "projection.runId"];
for (const claim of [...runClaims, "all"]) test(`explicit Run target rejects ${claim} rebinding before identity learning or downstream reads`, async t => {
  const expectedRun = "run_expected";
  const raw = JSON.parse(JSON.stringify(claim === "all" ? nativeStatusReceipt({ ...workspaceIdentity, runId: "run_other" }) :
    statusWithClaim({ ...workspaceIdentity, runId: undefined }, claim, "run_other")));
  raw.result.requestId = "untrusted-start-mutation";
  const f = await fixture(t, args => args[1] === "worker-start" ? raw : undefined);
  const parameters = { ...request, runId: expectedRun };
  const rejected = await f.adapter.start(parameters);
  assert.equal(rejected.submission, "unknown");
  assert.deepEqual(rejected.identity, { host: "local", runId: expectedRun });
  assert.deepEqual(rejected.evidence.start.value, raw);
  assert.match(rejected.diagnostic, /runId/);
  const start = f.calls.find(c => c.args[1] === "worker-start");
  assert.equal(start.args[start.args.indexOf("--run") + 1], expectedRun);
  const restarted = new OrcaAdapter(f.root, f.cli);
  assert.deepEqual((await restarted.start(parameters)).identity, rejected.identity);
  assert.deepEqual((await restarted.reconcile(request.requestId)).identity, rejected.identity);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  assert.equal(f.calls.filter(c => ["request-show", "worker-show", "worker-read", "task-list"].includes(c.args[1])).length, 0);
});

for (const shape of ["matching", "missing", "null"]) test(`explicit Run target survives ${shape} optional native Run claims`, async t => {
  const expectedRun = "run_expected", identity = { ...workspaceIdentity, runId: expectedRun };
  const raw = nativeStatusReceipt({ ...identity, runId: shape === "matching" ? expectedRun : shape === "null" ? null : undefined });
  const f = await fixture(t, args => {
    if (["worker-start", "worker-show"].includes(args[1])) return raw;
    if (args[1] === "task-list") return { ok: true, result: { tasks: [nativeTaskRow(identity)] } };
  });
  const parameters = { ...request, runId: expectedRun };
  assert.equal((await f.adapter.start(parameters)).identity.runId, expectedRun);
  const restarted = new OrcaAdapter(f.root, f.cli), saved = await restarted.reconcile(request.requestId);
  assert.equal(saved.identity.runId, expectedRun);
  assert.equal(saved.evidence.report.incomplete, false);
  const lookup = f.calls.find(c => c.args[1] === "task-list");
  assert.equal(lookup.args[lookup.args.indexOf("--run") + 1], expectedRun);
  assert.equal((await restarted.start(parameters)).identity.runId, expectedRun);
  await assert.rejects(restarted.start({ ...parameters, runId: "run_changed" }), /different parameters/);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("explicit Run target is durable before submission and survives response loss, restart and deletion", async t => {
  const expectedRun = "run_expected", parameters = { ...request, runId: expectedRun };
  let beforeSubmission;
  const f = await fixture(t, async args => {
    if (args[1] === "worker-start") {
      beforeSubmission = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
      throw Error("synthetic lost launch response");
    }
  });
  const saved = await f.adapter.start(parameters);
  assert.equal(beforeSubmission.identity.runId, expectedRun);
  assert.equal(beforeSubmission.submission, "submitting");
  assert.equal(saved.submission, "unknown");
  assert.deepEqual(saved.identity, { host: "local", runId: expectedRun });
  const restarted = new OrcaAdapter(f.root, f.cli);
  assert.equal((await restarted.get(request.requestId)).identity.runId, expectedRun);
  assert.equal((await restarted.start(parameters)).submission, "unknown");
  await assert.rejects(restarted.start({ ...parameters, runId: "run_changed" }), /different parameters/);
  assert.equal((await restarted.reconcile(request.requestId)).identity.runId, expectedRun);
  const tombstone = await restarted.deleteEvidence(request.requestId);
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.identity.runId, expectedRun);
  assert.equal((await new OrcaAdapter(f.root, f.cli).start(parameters)).deleted, true);
  assert.equal(f.calls.length, 1, "response loss never authorizes another native operation");
});

test("invalid explicit Run targets reject before reserving or submitting", async t => {
  const f = await fixture(t);
  for (const runId of ["", " ", null, false]) await assert.rejects(f.adapter.start({ ...request, runId }), /nonblank exact Run/);
  assert.deepEqual(await f.adapter.list(), []);
  assert.deepEqual(f.calls, []);
});

test("same request and parameters replays after completion/restart; parameter changes reject", async t => {
  const f = await fixture(t, args => args[1] === "worker-show" ? receipt("succeeded") : undefined);
  await f.adapter.start(request); await f.adapter.reconcile(request.requestId);
  const restarted = new OrcaAdapter(f.root, f.cli);
  assert.equal((await restarted.start({ ...request, origin: "orca_session_id:restarted" })).state.assignment, "succeeded");
  await assert.rejects(restarted.start({ ...request, task: "changed" }), /different parameters/);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("concurrent adapter instances reserve one submission and cannot turn an in-flight attempt into a duplicate", async t => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, async args => { if (args[1] === "worker-start") { entered(); await pending; return receipt(); } });
  const first = f.adapter.start(request); await ready;
  const second = await new OrcaAdapter(f.root, f.cli).start(request);
  assert.equal(second.submission, "submitting"); finish(); await first;
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("cross-instance deletion during launch keeps late exact identities without restoring evidence", async t => {
  const entered = deferred(), resume = deferred();
  const f = await fixture(t, async args => {
    if (args[1] === "worker-start") { entered.resolve(); await resume.promise; return receipt(); }
  });
  const launching = f.adapter.start(request); await entered.promise;
  const other = new OrcaAdapter(f.root, f.cli);
  assert.equal((await other.deleteEvidence(request.requestId)).deleted, true);
  resume.resolve();
  await assert.rejects(launching, /deleted/);
  const saved = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
  assert.equal(saved.deleted, true);
  assert.equal(saved.identity.dispatchId, "ctx_stage1");
  assert.equal(saved.identity.taskId, "task_stage1"); assert.equal(saved.identity.runId, "run_ticket");
  assert.equal(saved.identity.workspaceId, "repo::/ticket"); assert.equal(saved.identity.sessionHandle, "structworker_stage1");
  assert.equal(saved.identity.nativeRequestId, "native-request");
  assert.equal(saved.evidence, undefined); assert.equal(saved.origin, undefined);
  const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"));
  for (const name of await readdir(dir)) {
    assert.ok(name === "deleted.json" || name === "evidence" || name.startsWith("recovery-"));
    const text = await readFile(path.join(dir, name), "utf8");
    assert.ok(!text.includes(request.task) && !text.includes(request.origin) && !text.includes('"evidence"'));
  }
  assert.equal((await other.start(request)).identity.dispatchId, "ctx_stage1");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

for (const boundary of ["before_temp_open", "after_temp_open", "before_rename", "after_rename"]) {
  test(`completed deletion fences ordinary evidence at ${boundary} even without writer cleanup`, async t => {
    const f = await fixture(t, args => args[1] === "worker-show" ? receipt("succeeded") : undefined);
    await f.adapter.start(request); await f.adapter.reconcile(request.requestId);
    const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"));
    const entered = deferred(), resume = deferred(), originalOpen = fs.open, originalRename = fs.rename;
    const pause = async () => { entered.resolve(); await resume.promise; };
    t.mock.method(fs, "open", async (file, ...args) => {
      const statusTemp = String(file).includes("/status.json.") && String(file).endsWith(".next");
      if (statusTemp && boundary === "before_temp_open") await pause();
      const handle = await originalOpen(file, ...args);
      if (statusTemp && boundary === "after_temp_open") await pause();
      return handle;
    });
    t.mock.method(fs, "rename", async (source, target) => {
      const status = String(target).endsWith("/status.json");
      if (status && boundary === "before_rename") await pause();
      const result = await originalRename(source, target);
      if (status && boundary === "after_rename") { await pause(); throw Error("interrupted after publication; no postcheck cleanup"); }
      return result;
    });
    syncBuiltinESMExports();
    const pending = f.adapter.reconcile(request.requestId).then(value => ({ value }), error => ({ error }));
    try {
      await entered.promise;
      await new OrcaAdapter(f.root, f.cli).deleteEvidence(request.requestId);
      resume.resolve();
      assert.ok((await pending).error, "delayed writer cannot publish after the completed deletion fence");
      const files = await readdir(dir);
      assert.ok(files.every(name => name === "deleted.json" || name === "evidence" || name.startsWith("recovery-")));
      assert.equal((await fs.lstat(path.join(dir, "evidence"))).isFile(), true);
      for (const name of files) {
        const text = await readFile(path.join(dir, name), "utf8");
        assert.ok(!text.includes(request.origin) && !text.includes(request.task) && !text.includes("partial output") && !text.includes("worker_report"));
      }
      const saved = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
      assert.equal(saved.deleted, true); assert.equal(saved.identity.dispatchId, "ctx_stage1"); assert.equal(saved.evidence, undefined);
      await new OrcaAdapter(f.root, f.cli).start(request);
      assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
    } finally { resume.resolve(); await pending; t.mock.restoreAll(); syncBuiltinESMExports(); }
  });
}

test("overlapping deletion never removes a completed evidence publication fence", async t => {
  const f = await fixture(t); await f.adapter.start(request);
  const entered = deferred(), resume = deferred(), original = fs.rmdir;
  let first = true;
  t.mock.method(fs, "rmdir", async (...args) => {
    if (first) { first = false; entered.resolve(); await resume.promise; }
    return original(...args);
  });
  syncBuiltinESMExports();
  const deleting = f.adapter.deleteEvidence(request.requestId);
  try {
    await entered.promise;
    await new OrcaAdapter(f.root, f.cli).deleteEvidence(request.requestId);
    const [dir] = await readdir(f.root), fence = path.join(f.root, dir, "evidence"), before = await fs.lstat(fence);
    resume.resolve(); await deleting;
    assert.equal((await fs.lstat(fence)).ino, before.ino, "second deletion must not unlink the completed one-way barrier");
    assert.equal((await new OrcaAdapter(f.root, f.cli).get(request.requestId)).deleted, true);
  } finally { resume.resolve(); await deleting; t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("flat existing ledgers remain readable and replay-safe while new snapshots adopt fenced evidence storage", async t => {
  const f = await fixture(t); await f.adapter.start(request);
  const [name] = await readdir(f.root), dir = path.join(f.root, name), evidence = path.join(dir, "evidence");
  for (const file of await readdir(evidence)) await fs.rename(path.join(evidence, file), path.join(dir, file));
  await fs.rmdir(evidence);
  await writeFile(path.join(dir, "operation-stop.json"), "");
  const restarted = new OrcaAdapter(f.root, f.cli);
  assert.equal((await restarted.list())[0].identity.dispatchId, "ctx_stage1");
  await restarted.start(request); await restarted.reconcile(request.requestId);
  assert.equal((await restarted.control(request.requestId, "stop")).operations.stop.state, "unknown");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-stop").length, 0);
  assert.ok((await readFile(path.join(evidence, "status.json"), "utf8")).includes("ctx_stage1"));
  await restarted.deleteEvidence(request.requestId);
  assert.equal((await fs.lstat(evidence)).isFile(), true);
  assert.ok((await readdir(dir)).every(file => file === "evidence" || file === "deleted.json" || file.startsWith("recovery-")));
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

for (const action of ["stop", "release"]) test(`cross-instance deletion keeps late ${action} mutation identity only`, async t => {
  const entered = deferred(), resume = deferred(), response = nativeControlReceipt(action, { state: "retained" });
  const f = await fixture(t, async args => {
    if (args[1] === `worker-${action}`) { entered.resolve(); await resume.promise; return response; }
  });
  await f.adapter.start(request);
  const operation = f.adapter.control(request.requestId, action); await entered.promise;
  await new OrcaAdapter(f.root, f.cli).deleteEvidence(request.requestId);
  resume.resolve(); await assert.rejects(operation, /deleted/);
  const saved = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
  assert.equal(saved.deleted, true); assert.equal(saved.identity.dispatchId, "ctx_stage1");
  assert.deepEqual(saved.operations[action], { state: "unknown", nativeRequestId: response.result.mutation.requestId });
  assert.equal(saved.evidence, undefined);
  assert.equal(f.calls.filter(c => c.args[1] === `worker-${action}`).length, 1);
});

test("interrupted reservation and missing receipts remain unresolved without automatic relaunch", async t => {
  const f = await fixture(t, args => { if (args[1] === "worker-start") throw Error("lost response"); });
  assert.equal((await f.adapter.start(request)).submission, "unknown");
  const restarted = new OrcaAdapter(f.root, f.cli);
  await restarted.reconcile(request.requestId);
  assert.equal((await restarted.start(request)).submission, "unknown");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  const id = "interrupted-before-record";
  await mkdir(path.join(f.root, createHash("sha256").update(id).digest("hex")));
  await assert.rejects(restarted.start({ ...request, requestId: id }), /interrupted reservation/);
  assert.equal((await restarted.list()).filter(r => r.submission === "unknown").length, 2);
});

for (const failure of ["native_unknown", "lost_stop_response"]) test(`cross-instance cancellation before launch receipt honors one exact guarded stop (${failure})`, async t => {
  const entered = deferred(), resume = deferred();
  const f = await fixture(t, async args => {
    if (args[1] === "worker-start") { entered.resolve(); await resume.promise; return receipt(); }
    if (args[1] === "worker-stop") {
      if (failure === "lost_stop_response") throw Error("stop reply lost");
      return { ok: false, result: { state: "stop_unknown", requestId: "exact-stop-request" } };
    }
  });
  const launching = f.adapter.start(request); await entered.promise;
  const other = new OrcaAdapter(f.root, f.cli);
  const pending = await other.cancel(request.requestId);
  assert.equal(pending.evidence.cancellation.value.state, "pending_identity");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-stop").length, 0);
  resume.resolve(); await launching;
  const saved = await new OrcaAdapter(f.root, f.cli).reconcile(request.requestId);
  assert.equal(saved.evidence.cancellation.value.state, "stop_reserved");
  assert.equal(saved.evidence.cancellation.value.dispatchId, "ctx_stage1");
  assert.equal(saved.state.assignment, "in_progress");
  if (failure === "lost_stop_response") assert.equal(saved.operations.stop.state, "unknown");
  else assert.equal(saved.operations.stop.receipt.value.result.state, "stop_unknown");
  await Promise.all([other.reconcile(request.requestId), new OrcaAdapter(f.root, f.cli).reconcile(request.requestId)]);
  const stops = f.calls.filter(c => c.args[1] === "worker-stop");
  assert.equal(stops.length, 1); assert.equal(stops[0].args.at(-1), "ctx_stage1");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("restart reconciliation consumes pending cancellation after saved launch identity", async t => {
  const f = await fixture(t); await f.adapter.start(request);
  const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"));
  await writeFile(path.join(dir, "cancellation.json"), JSON.stringify({ state: "pending_identity", requestedAt: "before-receipt" }));
  const saved = await new OrcaAdapter(f.root, f.cli).reconcile(request.requestId);
  assert.equal(saved.evidence.cancellation.value.state, "stop_reserved");
  assert.equal(f.calls.filter(c => c.args[1] === "worker-stop").length, 1);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-stop")[0].args.at(-1), "ctx_stage1");
});

test("cancellation with a lost start receipt stays durably pending for exact native recovery", async t => {
  const f = await fixture(t, args => { if (args[1] === "worker-start") throw Error("lost start receipt"); });
  await f.adapter.start(request);
  const result = await f.adapter.cancel(request.requestId);
  assert.equal(result.submission, "unknown");
  assert.equal(result.evidence.cancellation.value.state, "pending_identity");
  assert.equal(result.evidence.cancellation.incomplete, true);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-stop").length, 0);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("nonzero failed-start receipt is preserved with exact identities, never headless retry", async t => {
  const failure = receipt(); failure.ok = false; failure.result.state = "outcome_unknown";
  const f = await fixture(t, args => args[1] === "worker-start" ? failure : undefined);
  const saved = await f.adapter.start(request);
  assert.equal(saved.identity.dispatchId, "ctx_stage1");
  assert.equal(saved.evidence.start.value.result.state, "outcome_unknown");
  assert.match(saved.diagnostic, /could not confirm/);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("exact existing checkout is resolved to its instance; each new stage gets native agent launch not terminal reuse", async t => {
  let stage = 0;
  const f = await fixture(t, args => {
    if (args[1] === "worker-start") {
      const r = receipt("succeeded", "released"); stage++;
      if (stage === 2) { r.result.dispatch.id = r.result.worker.dispatchId = r.result.projection.dispatchId = "ctx_stage2"; r.result.dispatch.assigneeHandle = r.result.worker.agentTerminalHandle = "structworker_stage2"; }
      return r;
    }
  });
  const first = await f.adapter.start(request);
  await f.adapter.control(request.requestId, "release");
  const second = await f.adapter.start({ ...request, requestId: "ticket-stage-2", task: "Review the ticket", agentId: "review", worktree: first.identity.workspaceSelector, repo: undefined, baseBranch: undefined });
  assert.notEqual(first.identity.sessionHandle, second.identity.sessionHandle);
  assert.notEqual(first.identity.dispatchId, second.identity.dispatchId);
  assert.equal(first.identity.workspaceId, second.identity.workspaceId);
  const starts = f.calls.filter(c => c.args[1] === "worker-start");
  assert.equal(starts.length, 2);
  assert.equal(starts[1].args[starts[1].args.indexOf("--worktree") + 1], first.identity.workspaceSelector);
  assert.ok(starts.every(c => c.args.includes("--agent") && !c.args.includes("--terminal")));
  assert.ok(!f.calls.some(c => ["terminal", "rm"].includes(c.args[0]) || c.args[1] === "rm"));
});

test("placement rejects ambiguous selectors, new-worktree creation flags on reuse and missing model for effort", async t => {
  const f = await fixture(t);
  for (const worktree of ["current", "active", "name:ticket", "branch:develop", "/path"]) await assert.rejects(f.adapter.start({ ...request, worktree }), /exact/);
  await assert.rejects(f.adapter.start({ ...request, repo: undefined }), /explicit Orca repo/);
  await assert.rejects(f.adapter.start({ ...request, worktree: "identity:ticket" }), /Creation options/);
  await assert.rejects(f.adapter.start({ ...request, model: undefined }), /thinking requires/);
  assert.equal(f.calls.length, 0);
});

test("smoke allocation explicitly skips native setup without changing default adapter launches", async t => {
  const f = await fixture(t);
  const first = smokeFirstRequest({ key: "scoped-smoke", origin: request.origin, runId: "run_ticket", repo: request.repo, base: "develop", model: request.model, thinking: request.thinking }, "scoped read-only assignment");
  assert.equal(first.worktree, "new-child"); assert.equal(first.setup, "skip");
  await f.adapter.start(first);
  const [start] = f.calls;
  assert.equal(start.args[start.args.indexOf("--setup") + 1], "skip");
  await f.adapter.start(first);
  await assert.rejects(f.adapter.start({ ...first, setup: undefined }), /different parameters/);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("smoke stage 2 fails closed on actual adapter lost-start receipt after successful exact preflight", async t => {
  let starts = 0;
  const f = await fixture(t, args => {
    if (args[1] === "worker-start") { if (++starts === 2) throw Error("lost stage-2 receipt"); return receipt("succeeded", "released"); }
    if (args[1] === "worker-show") return receipt("succeeded", "released");
    if (args[1] === "task-list") return { ok: true, result: { tasks: [{ id: "task_stage1", result: JSON.stringify({ provenance: "worker_report", dispatchId: "ctx_stage1", outcome: "succeeded", body: "NATIVE_ORCA_STAGE_1_OK" }) }] } };
  });
  await f.adapter.start(request);
  const secondRequest = { requestId: "smoke-stage-2-lost", task: "Review same checkout", origin: request.origin, model: request.model, thinking: request.thinking };
  await assert.rejects(startSmokeStageTwo(f.adapter, request.requestId, secondRequest), /unproven.*do not retry/);
  const saved = await new OrcaAdapter(f.root, f.cli).get(secondRequest.requestId);
  assert.equal(saved.submission, "unknown");
  assert.equal(saved.identity.workspaceId, "repo::/ticket");
  assert.equal(saved.identity.workspaceSelector, "identity:exact-ticket-instance");
  assert.equal(saved.identity.dispatchId, undefined); assert.equal(saved.identity.sessionHandle, undefined);
  assert.equal(starts, 2, "one native start per stage, never a replacement after receipt loss");
});

test("setup is an explicit allocation-only skip policy, never a reuse creation flag", async t => {
  const f = await fixture(t);
  await assert.rejects(f.adapter.start({ ...request, repo: undefined, baseBranch: undefined, worktree: "identity:ticket", setup: "skip" }), /Creation options/);
  await assert.rejects(f.adapter.start({ ...request, setup: "run" }), /only explicit skip/);
  assert.equal(f.calls.length, 0);
});

test("failed existing-workspace preflight does not launch any assignment", async t => {
  const f = await fixture(t, args => args[0] === "worktree" ? { ok: false, error: { code: "workspace_missing" } } : undefined);
  const record = await f.adapter.start({ ...request, repo: undefined, baseBranch: undefined, worktree: "identity:missing" });
  assert.equal(record.submission, "rejected");
  assert.ok(!f.calls.some(c => c.args[1] === "worker-start"));
});

test("native receipt mapping never treats idle, zero exit, retained or pending release as stopped", () => {
  for (const release of ["retained", "release_pending", "release_unknown", "not_requested"]) {
    const native = receipt("succeeded", release).result;
    native.exitCode = 0; native.terminal = { idle: true };
    assert.deepEqual(mapNativeState(native), { assignment: "succeeded", liveness: "live", custody: "owned", release, resultAvailability: "pending" });
  }
  assert.equal(mapNativeState({ state: "released", exitCode: 0 }).release, "unknown");
  assert.equal(mapNativeState({ state: "ready" }).assignment, "unknown");
});

for (const action of ["stop", "release"]) {
  test(`${action} relays exact native operation once; unknown receipt remains separate from assignment outcome`, async t => {
    const f = await fixture(t, args => args[1] === `worker-${action}` ? { id: `request-${action}`, ok: false, result: { state: `${action}_unknown`, processAction: "closed_agent_terminal" } } : undefined);
    await f.adapter.start(request);
    const record = await f.adapter.control(request.requestId, action);
    assert.equal(record.state.assignment, "in_progress");
    assert.equal(record.operations[action].receipt.value.result.state, `${action}_unknown`);
    await new OrcaAdapter(f.root, f.cli).control(request.requestId, action);
    assert.equal(f.calls.filter(c => c.args[1] === `worker-${action}`).length, 1);
    assert.ok(f.calls.filter(c => c.args[1] === `worker-${action}`).every(c => c.args.at(-1) === "ctx_stage1"));
  });
}

async function addRecoveryFragment(root, operations) {
  const value = JSON.stringify({ identity: { host: "local" }, operations });
  const dir = path.join(root, createHash("sha256").update(request.requestId).digest("hex"));
  await writeFile(path.join(dir, `recovery-${createHash("sha256").update(value).digest("hex")}.json`), value);
}

for (const action of ["stop", "release"]) {
  test(`nested ${action} recovers durable mutation ID after interrupted snapshot, preserving uncertainty and rejecting conflicting fragments`, async t => {
    const response = nativeControlReceipt(action, { state: `${action}_unknown` }); response.ok = false;
    const nativeRequestId = response.result.mutation.requestId;
    const f = await fixture(t, args => args[1] === `worker-${action}` ? response : undefined);
    await f.adapter.start(request);
    const original = fs.rename;
    t.mock.method(fs, "rename", async (source, target) => {
      if (String(target).endsWith(`/operation-${action}.json`)) throw Object.assign(Error("interrupted operation snapshot"), { code: "EIO" });
      return original(source, target);
    });
    syncBuiltinESMExports();
    try { await assert.rejects(f.adapter.control(request.requestId, action), /interrupted operation snapshot/); }
    finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    const restarted = new OrcaAdapter(f.root, f.cli), expected = { state: "unknown", nativeRequestId };
    assert.deepEqual((await restarted.get(request.requestId)).operations[action], expected);
    assert.deepEqual((await restarted.start(request)).operations[action], expected);
    assert.deepEqual((await restarted.reconcile(request.requestId)).operations[action], expected);
    const duplicate = await restarted.control(request.requestId, action);
    assert.deepEqual(duplicate.operations[action], expected); assert.equal(duplicate.state.assignment, "in_progress");
    await addRecoveryFragment(f.root, { [action]: { nativeRequestId: "conflicting-exact-mutation" } });
    await assert.rejects(restarted.get(request.requestId), /Conflicting exact recovery/);
    await assert.rejects(restarted.control(request.requestId, action), /Conflicting exact recovery/);
    assert.equal(f.calls.filter(c => c.args[1] === `worker-${action}`).length, 1);
    assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  });

  test(`nested ${action} normal publication/restart/replay preserves exact ID and raw receipt, rejecting conflicting recovery`, async t => {
    const response = nativeControlReceipt(action), raw = structuredClone(response);
    const f = await fixture(t, args => args[1] === `worker-${action}` ? response : undefined);
    const before = await f.adapter.start(request);
    const original = await f.adapter.control(request.requestId, action);
    const restarted = new OrcaAdapter(f.root, f.cli), saved = await restarted.start(request);
    assert.deepEqual(saved.operations[action], original.operations[action]);
    assert.equal(saved.operations[action].nativeRequestId, raw.result.mutation.requestId);
    assert.equal(saved.operations[action].state, "recorded"); assert.deepEqual(saved.operations[action].receipt.value, raw);
    assert.deepEqual(response, raw, "normalization never modifies the native receipt");
    assert.deepEqual(saved.state, before.state, "a mutation receipt is not a fresh outcome/custody projection");
    assert.deepEqual((await restarted.control(request.requestId, action)).operations[action], saved.operations[action]);
    assert.deepEqual((await restarted.reconcile(request.requestId)).operations[action], saved.operations[action]);
    await addRecoveryFragment(f.root, { [action]: { nativeRequestId: "different-recorded-id" } });
    await assert.rejects(restarted.get(request.requestId), /Conflicting exact recovery/);
    await assert.rejects(restarted.control(request.requestId, action), /Conflicting exact recovery/);
    assert.equal(f.calls.filter(c => c.args[1] === `worker-${action}`).length, 1);
    assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  });

  for (const shape of ["legacy-direct-only", "agreeing-nested-and-direct"]) test(`${action} ${shape} ID compatibility is exact`, async t => {
    const response = nativeControlReceipt(action);
    // Direct field is prior adapter/fixture compatibility, not the observed native shape.
    response.result.requestId = response.result.mutation.requestId;
    if (shape === "legacy-direct-only") delete response.result.mutation;
    const raw = structuredClone(response);
    const f = await fixture(t, args => args[1] === `worker-${action}` ? response : undefined);
    await f.adapter.start(request);
    const saved = await f.adapter.control(request.requestId, action);
    assert.equal(saved.operations[action].state, "recorded");
    assert.equal(saved.operations[action].nativeRequestId, response.result.requestId);
    assert.deepEqual(saved.operations[action].receipt.value, raw);
    assert.deepEqual((await new OrcaAdapter(f.root, f.cli).control(request.requestId, action)).operations[action], saved.operations[action]);
    assert.equal(f.calls.filter(c => c.args[1] === `worker-${action}`).length, 1);
  });

  for (const [name, result, error] of [
    ["contradictory-direct", { requestId: "different-mutation" }, /Conflicting explicit control mutation requestId/],
    ["null-nested", { mutation: { requestId: null } }, /Invalid explicit control mutation requestId/],
    ["empty-nested", { mutation: { requestId: "" } }, /Invalid explicit control mutation requestId/],
    ["blank-nested-valid-direct", { mutation: { requestId: " " }, requestId: `native-${action}-mutation` }, /Invalid explicit control mutation requestId/],
    ["nonstring-nested", { mutation: { requestId: 42 } }, /Invalid explicit control mutation requestId/],
    ["null-direct", { requestId: null }, /Invalid explicit control mutation requestId/],
    ["blank-direct", { requestId: " " }, /Invalid explicit control mutation requestId/],
    ["nonstring-direct", { requestId: { id: "not-a-request-id" } }, /Invalid explicit control mutation requestId/],
    ["null-container", { mutation: null }, /Invalid native control mutation object/],
    ["array-container", { mutation: [] }, /Invalid native control mutation object/],
    ["string-container", { mutation: "not-a-mutation-object" }, /Invalid native control mutation object/],
  ]) test(`${action} ${name} preserves raw receipt and durable unknown diagnostic without retry`, async t => {
    const response = nativeControlReceipt(action, result), raw = structuredClone(response);
    const f = await fixture(t, args => args[1] === `worker-${action}` ? response : undefined);
    const before = await f.adapter.start(request);
    const saved = await f.adapter.control(request.requestId, action), operation = saved.operations[action];
    assert.equal(operation.state, "unknown"); assert.equal(operation.nativeRequestId, undefined);
    assert.match(operation.diagnostic, error); assert.ok(Buffer.byteLength(operation.diagnostic) <= 1024);
    assert.deepEqual(operation.receipt.value, raw); assert.deepEqual(response, raw);
    assert.deepEqual(saved.state, before.state);
    const restarted = new OrcaAdapter(f.root, f.cli);
    assert.deepEqual((await restarted.get(request.requestId)).operations[action], operation);
    assert.deepEqual((await restarted.control(request.requestId, action)).operations[action], operation);
    assert.equal(f.calls.filter(c => c.args[1] === `worker-${action}`).length, 1);
  });

  test(`${action} never infers mutation ID from envelope/message/assignment/session IDs`, async t => {
    const response = nativeControlReceipt(action, { taskId: "task_stage1", runId: "run_ticket", terminal: "structworker_stage1",
      message: { id: "report-message" }, mutation: { id: "not-requestId", replayed: false } });
    const f = await fixture(t, args => args[1] === `worker-${action}` ? response : undefined);
    await f.adapter.start(request);
    const operation = (await f.adapter.control(request.requestId, action)).operations[action];
    assert.equal(operation.state, "recorded"); assert.equal(operation.nativeRequestId, undefined);
    assert.deepEqual(operation.receipt.value, response);
    assert.deepEqual((await new OrcaAdapter(f.root, f.cli).control(request.requestId, action)).operations[action], operation);
    assert.equal(f.calls.filter(c => c.args[1] === `worker-${action}`).length, 1);
  });

  test(`${action} existing raw receipt is read/replayed without retroactive metadata enrichment`, async t => {
    const f = await fixture(t); await f.adapter.start(request);
    const operation = { state: "recorded", receipt: boundEvidence(nativeControlReceipt(action)) };
    const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"));
    const target = path.join(dir, "evidence", `operation-${action}.json`), raw = JSON.stringify(operation);
    await writeFile(target, raw);
    const restarted = new OrcaAdapter(f.root, f.cli);
    assert.deepEqual((await restarted.get(request.requestId)).operations[action], operation);
    assert.deepEqual((await restarted.control(request.requestId, action)).operations[action], operation);
    assert.equal(await readFile(target, "utf8"), raw);
    assert.equal(f.calls.filter(c => c.args[1] === `worker-${action}`).length, 0);
  });
}

test("invalid or unsupported recovery operation identities fail closed", async t => {
  for (const [action, nativeRequestId] of [["stop", ""], ["release", " "], ["stop", 42], ["kill", "unsupported"]]) {
    const f = await fixture(t); await f.adapter.start(request);
    await addRecoveryFragment(f.root, { [action]: { nativeRequestId } });
    await assert.rejects(f.adapter.get(request.requestId), /Invalid exact operation recovery identity/);
    assert.equal(f.calls.filter(c => ["worker-stop", "worker-release"].includes(c.args[1])).length, 0);
  }
});

for (const category of ["stop", "release", "notification"]) for (const contents of ["", '{"state":']) {
  test(`${category} incomplete reservation (${contents.length} bytes) preserves request identity and never repeats the effect`, async t => {
    const f = await fixture(t, args => args[1] === "worker-start" ? receipt("succeeded") : undefined);
    await f.adapter.start(request);
    const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"));
    const name = category === "notification" ? "notification.json" : `operation-${category}.json`;
    await writeFile(path.join(dir, name), contents);
    const restarted = new OrcaAdapter(f.root, f.cli);
    const saved = await restarted.get(request.requestId);
    assert.equal(saved.identity.dispatchId, "ctx_stage1");
    assert.equal(saved.evidence.start.value.result.dispatch.id, "ctx_stage1");
    assert.equal((await restarted.list())[0].requestId, request.requestId);
    if (category === "notification") {
      assert.equal(saved.notification, "unknown"); assert.equal(saved.evidence.notification.incomplete, true);
      await restarted.notify(request.requestId);
    } else {
      assert.equal(saved.operations[category].state, "unknown"); assert.equal(saved.operations[category].receipt.incomplete, true);
      await restarted.control(request.requestId, category);
    }
    assert.equal(f.calls.filter(c => c.args[1] === (category === "notification" ? "send" : `worker-${category}`)).length, 0);
    assert.equal((await restarted.reconcile(request.requestId)).identity.dispatchId, "ctx_stage1");
  });
}

for (const outcome of ["succeeded", "failed", "cancelled", "interrupted", "abandoned"]) {
  test(`bounded durable output and exact Task evidence survive restart for ${outcome}`, async t => {
    const f = await fixture(t, args => {
      if (args[1] === "worker-show") return receipt(outcome, "retained");
      if (args[1] === "task-list") return { ok: true, result: { tasks: [{ id: "task_stage1", result: ["succeeded", "failed"].includes(outcome) ? JSON.stringify({ provenance: "worker_report", outcome, dispatchId: "ctx_stage1", body: "native result" }) : null }] } };
      if (args[1] === "worker-read") return { ok: true, result: { transcript: { messages: [{ text: "x".repeat(100_000) }], limited: true } } };
    });
    await f.adapter.start(request); await f.adapter.reconcile(request.requestId);
    const saved = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
    assert.equal(saved.state.assignment, outcome); assert.equal(saved.state.release, "retained");
    assert.equal(saved.evidence.output.truncated, true); assert.equal(saved.evidence.output.incomplete, true);
    assert.ok(Buffer.byteLength(saved.evidence.output.text) <= 24 * 1024);
    assert.equal(saved.evidence.report.value.id, "task_stage1");
    assert.equal(saved.evidence.report.incomplete, !["succeeded", "failed"].includes(outcome));
  });
}

for (const outcome of ["succeeded", "failed"]) test(`first ${outcome} accepted Task report is captured despite output transport failure and survives restart`, async t => {
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") return receipt(outcome);
    if (args[1] === "worker-read") throw Error("output source transport unavailable");
    if (args[1] === "task-list") return { ok: true, result: { tasks: [{ id: "task_stage1", result: JSON.stringify({ provenance: "worker_report", dispatchId: "ctx_stage1", outcome, body: "independent accepted report" }) }] } };
  });
  await f.adapter.start(request);
  const first = await f.adapter.reconcile(request.requestId);
  assert.equal(first.evidence.output.incomplete, true); assert.equal(first.observations.output.value.source, "output");
  assert.match(first.observations.output.value.error, /output source transport/);
  assert.equal(first.evidence.report.incomplete, false);
  assert.equal(JSON.parse(first.evidence.report.value.result).body, "independent accepted report");
  assert.equal(first.state.assignment, outcome); assert.equal(first.state.liveness, "live", "output transport cannot erase validated native status");
  assert.equal(first.state.resultAvailability, "available");
  const restarted = new OrcaAdapter(f.root, f.cli);
  assert.deepEqual((await restarted.get(request.requestId)).evidence.report, first.evidence.report);
  const refreshed = await restarted.reconcile(request.requestId);
  assert.deepEqual(refreshed.evidence.report, first.evidence.report); assert.equal(refreshed.observations.output.incomplete, true);
  assert.equal(f.calls.filter(c => c.args[1] === "task-list").length, 2);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
});

test("invalid native status never authorizes independent output or accepted-report lookup", async t => {
  for (const kind of ["refused", "foreign"]) {
    const f = await fixture(t, args => {
      if (args[1] === "worker-show") {
        const reply = receipt("succeeded");
        if (kind === "refused") reply.ok = false; else reply.result.dispatch.id = "ctx_foreign";
        return reply;
      }
    });
    await f.adapter.start(request); const saved = await f.adapter.reconcile(request.requestId);
    assert.equal(saved.state.liveness, "unknown"); assert.equal(saved.observations.error.value.source, "status");
    assert.equal(saved.identity.dispatchId, "ctx_stage1"); assert.equal(saved.evidence.report, undefined);
    assert.equal(f.calls.filter(c => ["worker-read", "task-list"].includes(c.args[1])).length, 0);
  }
});

test("Task-report transport failure preserves independently captured terminal output", async t => {
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") return receipt("succeeded");
    if (args[1] === "worker-read") return { ok: true, result: { dispatchId: "ctx_stage1", transcript: { messages: [{ text: "available independent output" }], limited: false } } };
    if (args[1] === "task-list") throw Error("Task-report source unavailable");
  });
  await f.adapter.start(request); const saved = await f.adapter.reconcile(request.requestId);
  assert.equal(saved.evidence.output.value.result.transcript.messages[0].text, "available independent output");
  assert.equal(saved.evidence.output.incomplete, false); assert.equal(saved.observations.report.incomplete, true);
  assert.equal(saved.observations.report.value.source, "report"); assert.equal(saved.state.liveness, "live");
  const restarted = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
  assert.deepEqual(restarted.evidence.output, saved.evidence.output);
  assert.deepEqual(restarted.observations.report, saved.observations.report);
});

for (const point of ["capture", "status"]) test(`report ${point} persistence failure after output transport error still blocks handoff`, async t => {
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") return receipt("succeeded");
    if (args[1] === "worker-read") throw Error("output source unavailable");
  });
  await f.adapter.start(request);
  const method = point === "capture" ? "link" : "rename", original = fs[method];
  t.mock.method(fs, method, async (source, target) => {
    if (String(target).endsWith(point === "capture" ? "/capture-report-1.json" : "/status.json")) throw Object.assign(Error("injected report persistence failure"), { code: "EIO" });
    return original(source, target);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.adapter.reconcile(request.requestId), /injected report persistence failure/);
    const restarted = new OrcaAdapter(f.root, f.cli), saved = await restarted.get(request.requestId);
    assert.equal(saved.identity.dispatchId, "ctx_stage1"); assert.ok(saved.evidence.start);
    assert.equal(saved.state.assignment, "in_progress", "failed persistence does not publish terminal handoff state");
    if (point === "status") assert.equal(saved.evidence.report.incomplete, false, "already-published accepted capture survives later snapshot failure");
    await restarted.notify(request.requestId);
    assert.equal(f.calls.filter(c => c.args[1] === "send").length, 0);
    assert.equal(f.calls.filter(c => c.args[1] === "task-list").length, 1);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

for (const outcome of ["succeeded", "failed"]) for (const mode of ["expired", "foreign", "malformed", "less_complete", "unavailable", "transport_error"]) {
  test(`durable ${outcome} output/report survive ${mode} native refresh and restart`, async t => {
    let lost = false;
    const report = { provenance: "worker_report", dispatchId: "ctx_stage1", outcome, body: "original accepted report" };
    const f = await fixture(t, args => {
      if (args[1] === "worker-show") return receipt(outcome);
      if (args[1] === "worker-read") {
        if (lost && mode === "transport_error") throw Error("source expired");
        if (lost && ["expired", "malformed"].includes(mode)) return { ok: false, error: { code: "source_unavailable" } };
        return { ok: true, result: { dispatchId: lost && mode === "foreign" ? "ctx_prior" : "ctx_stage1", available: !(lost && mode === "unavailable"), transcript: { messages: [{ text: lost ? "later output" : "original bounded output" }], limited: lost && mode === "less_complete" } } };
      }
      if (args[1] === "task-list") return { ok: true, result: { tasks: lost && mode === "expired" ? [] : [{ id: "task_stage1", result: lost && mode === "malformed" ? "{bad" : JSON.stringify({ ...report,
        ...(lost && mode === "foreign" ? { dispatchId: "ctx_prior" } : {}),
        ...(lost && mode === "unavailable" ? { outcome: "interrupted" } : {}),
        ...(lost && mode === "less_complete" ? { body: "x".repeat(100_000) } : {}),
      }) }] } };
    });
    await f.adapter.start(request);
    const original = await f.adapter.reconcile(request.requestId); lost = true;
    const refreshed = await new OrcaAdapter(f.root, f.cli).reconcile(request.requestId);
    assert.deepEqual(refreshed.evidence.output, original.evidence.output);
    assert.deepEqual(refreshed.evidence.report, original.evidence.report);
    assert.equal(refreshed.state.resultAvailability, "available", "durable capture availability is separate from latest source loss");
    if (mode === "transport_error") assert.equal(refreshed.observations.error.incomplete, true);
    else { assert.equal(refreshed.observations.output.incomplete, true); assert.equal(refreshed.observations.report.incomplete, true); }
    const restarted = await new OrcaAdapter(f.root, f.cli).reconcile(request.requestId);
    assert.deepEqual(restarted.evidence.output, original.evidence.output);
    assert.deepEqual(restarted.evidence.report, original.evidence.report);
    assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  });
}

test("a stale cross-instance status writer cannot erase an independently captured result", async t => {
  const entered = deferred(), resume = deferred();
  const f = await fixture(t, args => args[1] === "worker-show" ? receipt("succeeded") : undefined);
  await f.adapter.start(request);
  const stale = new OrcaAdapter(f.root, async args => {
    if (args[1] === "worker-show") { entered.resolve(); await resume.promise; return receipt("succeeded"); }
    if (args[1] === "worker-read") return { ok: false, error: { code: "expired" } };
    if (args[1] === "task-list") return { ok: true, result: { tasks: [] } };
  });
  const pending = stale.reconcile(request.requestId); await entered.promise;
  const captured = await f.adapter.reconcile(request.requestId);
  resume.resolve(); const refreshed = await pending;
  assert.deepEqual(refreshed.evidence.output, captured.evidence.output);
  assert.deepEqual(refreshed.evidence.report, captured.evidence.report);
  const restarted = await new OrcaAdapter(f.root, f.cli).get(request.requestId);
  assert.deepEqual(restarted.evidence.output, captured.evidence.output);
  assert.deepEqual(restarted.evidence.report, captured.evidence.report);
});

test("in-progress capture is not relabeled terminal after source loss and cannot block later terminal output", async t => {
  let phase = 0;
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") return receipt(phase ? "succeeded" : "in_progress");
    if (args[1] === "worker-read") return phase === 1 ? { ok: false, error: { code: "source_expired" } } :
      { ok: true, result: { dispatchId: "ctx_stage1", transcript: { messages: [{ text: phase === 0 ? "early progress" : "terminal partial output" }], limited: true } } };
  });
  await f.adapter.start(request); await f.adapter.reconcile(request.requestId);
  phase = 1; await f.adapter.reconcile(request.requestId);
  phase = 2; const terminal = await new OrcaAdapter(f.root, f.cli).reconcile(request.requestId);
  assert.equal(terminal.evidence.output.value.result.transcript.messages[0].text, "terminal partial output");
  assert.equal(terminal.evidence.output.incomplete, true);
});

test("capture publication failure blocks handoff without losing prior exact start identity or output", async t => {
  let terminal = false;
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") return receipt(terminal ? "succeeded" : "in_progress");
    if (args[1] === "worker-read") return { ok: true, result: { dispatchId: "ctx_stage1", transcript: { messages: [{ text: terminal ? "terminal output" : "prior bounded progress" }], limited: false } } };
  });
  await f.adapter.start(request);
  const prior = await f.adapter.reconcile(request.requestId); terminal = true;
  const original = fs.link;
  t.mock.method(fs, "link", async (source, target) => {
    if (target.endsWith("capture-output-2.json")) throw Object.assign(Error("injected evidence publication failure"), { code: "EIO" });
    return original(source, target);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.adapter.reconcile(request.requestId), /injected evidence publication failure/);
    const saved = await f.adapter.get(request.requestId);
    assert.equal(saved.identity.dispatchId, "ctx_stage1");
    assert.equal(saved.state.assignment, "in_progress", "failed capture must not publish a new terminal handoff snapshot");
    assert.ok(saved.evidence.start);
    assert.deepEqual(saved.evidence.output, prior.evidence.output);
    assert.equal(f.calls.filter(c => c.args[1] === "send").length, 0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("existing pre-capture valid snapshots survive the first unavailable refresh", async t => {
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") return receipt("succeeded");
    if (args[1] === "worker-read") return { ok: false, error: { code: "expired" } };
    if (args[1] === "task-list") return { ok: true, result: { tasks: [] } };
  });
  const legacy = await f.adapter.start(request); legacy.state.assignment = "succeeded";
  legacy.evidence.output = boundEvidence({ ok: true, result: { dispatchId: "ctx_stage1", transcript: { messages: [{ text: "legacy output" }], limited: false } } });
  legacy.evidence.report = boundEvidence({ id: "task_stage1", result: JSON.stringify({ provenance: "worker_report", dispatchId: "ctx_stage1", outcome: "succeeded", body: "legacy accepted report" }) });
  const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"));
  await writeFile(path.join(dir, "status.json"), JSON.stringify(legacy));
  const saved = await new OrcaAdapter(f.root, f.cli).reconcile(request.requestId);
  assert.deepEqual(saved.evidence.output, legacy.evidence.output);
  assert.deepEqual(saved.evidence.report, legacy.evidence.report);
  assert.equal(saved.observations.output.incomplete, true);
});

test("missing or prior-attempt native Task report is marked incomplete, never accepted for the current Dispatch", async t => {
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") return receipt("succeeded");
    if (args[1] === "task-list") return { ok: true, result: { tasks: [{ id: "task_stage1", result: JSON.stringify({ provenance: "worker_report", dispatchId: "ctx_prior", outcome: "succeeded", body: "prior output" }) }] } };
  });
  await f.adapter.start(request);
  const record = await f.adapter.reconcile(request.requestId);
  assert.equal(record.evidence.report.incomplete, true);
  assert.equal(record.state.assignment, "succeeded", "native outcome remains distinct from report availability");
});

test("explicit evidence deletion leaves minimal durable tombstone that prevents replay execution", async t => {
  const f = await fixture(t);
  await f.adapter.start(request); await f.adapter.reconcile(request.requestId);
  await f.adapter.deleteEvidence(request.requestId);
  const restarted = new OrcaAdapter(f.root, f.cli);
  const tombstone = await restarted.start(request);
  assert.equal(tombstone.deleted, true); assert.equal(tombstone.evidence, undefined); assert.equal(tombstone.origin, undefined);
  const [dir] = await readdir(f.root);
  assert.ok((await readdir(path.join(f.root, dir))).every(name => name === "evidence" || name === "deleted.json" || /^recovery-[a-f0-9]{64}\.json$/.test(name)));
  assert.equal((await fs.lstat(path.join(f.root, dir, "evidence"))).isFile(), true);
  assert.equal(await readFile(path.join(f.root, dir, "evidence"), "utf8"), "");
  assert.equal(tombstone.identity.dispatchId, "ctx_stage1", "minimal recovery identities survive explicit evidence deletion");
  await assert.rejects(restarted.start({ ...request, task: "do more" }), /different parameters/);
  assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  assert.equal((await restarted.reconcile(request.requestId)).deleted, true);
});

for (const outcome of ["succeeded", "failed", "cancelled", "interrupted", "abandoned"]) for (const source of ["partial-output", "bounded-output", "accepted-report"]) {
  test(`evidence-ready ${outcome} notification waits for durable ${source} across restart`, async t => {
    let ready = false;
    const f = await fixture(t, args => {
      if (args[1] === "worker-show") return receipt(outcome);
      if (args[1] === "worker-read") {
        if (source === "accepted-report") return { ok: true, result: { dispatchId: "ctx_foreign", transcript: { messages: [], limited: false } } };
        if (!ready) {
          if (source === "bounded-output") throw Error("synthetic output transport unavailable");
          return { ok: false, error: { code: "synthetic_output_unavailable" } };
        }
        return { ok: true, result: { dispatchId: "ctx_stage1", transcript: {
          messages: [{ text: source === "bounded-output" ? "x".repeat(100_000) : "synthetic partial output" }], limited: true,
        } } };
      }
      if (args[1] === "task-list") return { ok: true, result: { tasks: ready && source === "accepted-report" ? [nativeTaskRow(workspaceIdentity, { outcome })] : [] } };
    });
    await f.adapter.start(request);
    const first = await f.adapter.reconcile(request.requestId);
    assert.equal(first.state.assignment, outcome);
    assert.equal(first.state.resultAvailability, "unavailable");
    assert.equal(first.observations.output.incomplete, true);
    assert.equal((await f.adapter.notify(request.requestId)).notification, "pending");
    const restarted = new OrcaAdapter(f.root, f.cli);
    assert.equal((await restarted.notify(request.requestId)).notification, "pending");
    const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"), "evidence");
    assert.equal((await readdir(dir)).includes("notification.json"), false, "unavailable diagnostics cannot consume notification admission");
    assert.equal(f.calls.filter(c => c.args[1] === "send").length, 0);
    assert.deepEqual((await restarted.get(request.requestId)).observations.output, first.observations.output);
    ready = true;
    const captured = await restarted.reconcile(request.requestId);
    assert.equal(captured.state.resultAvailability, "available");
    if (source === "accepted-report") assert.equal(captured.evidence.report.incomplete, false);
    else {
      assert.equal(captured.evidence.output.incomplete, true, "partial capture is sufficient; full transcripts are not required");
      assert.equal(captured.evidence.output.truncated, source === "bounded-output");
    }
    const afterCapture = new OrcaAdapter(f.root, f.cli);
    assert.equal((await afterCapture.notify(request.requestId)).notification, "sent");
    await restarted.notify(request.requestId);
    const sends = f.calls.filter(c => c.args[1] === "send");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].args[sends[0].args.indexOf("--to") + 1], request.origin);
    assert.equal(f.calls.filter(c => c.args[1] === "worker-start").length, 1);
  });
}

test("terminal snapshot availability without a result capture cannot consume notification admission", async t => {
  const f = await fixture(t, args => args[1] === "worker-start" ? receipt("succeeded") : undefined);
  const snapshot = await f.adapter.start(request);
  assert.equal((await f.adapter.notify(request.requestId)).notification, "pending");
  snapshot.state.resultAvailability = "available";
  snapshot.evidence.output = boundEvidence({ ok: false, error: { code: "synthetic_unavailable" } }, 4096, true);
  const dir = path.join(f.root, createHash("sha256").update(request.requestId).digest("hex"), "evidence");
  await writeFile(path.join(dir, "status.json"), JSON.stringify(snapshot));
  assert.equal((await new OrcaAdapter(f.root, f.cli).notify(request.requestId)).notification, "pending");
  assert.equal((await readdir(dir)).includes("notification.json"), false);
  assert.equal(f.calls.filter(c => c.args[1] === "send").length, 0);
});

test("terminal evidence-ready notification targets only stored origin and is not sent twice after restart", async t => {
  const f = await fixture(t, args => args[1] === "worker-show" ? receipt("failed") : undefined);
  await f.adapter.start(request); await f.adapter.reconcile(request.requestId);
  assert.equal((await f.adapter.notify(request.requestId)).notification, "sent");
  await new OrcaAdapter(f.root, f.cli).notify(request.requestId);
  const sent = f.calls.filter(c => c.args[1] === "send");
  assert.equal(sent.length, 1); assert.equal(sent[0].args[sent[0].args.indexOf("--to") + 1], request.origin);
});

test("missing notification origin and unknown delivery remain pending/retrievable, never retargeted or resent", async t => {
  const f = await fixture(t, args => { if (args[1] === "worker-show") return receipt("succeeded"); if (args[1] === "send") throw Error("delivery response lost"); });
  await f.adapter.start(request); await f.adapter.reconcile(request.requestId);
  await assert.rejects(f.adapter.notify(request.requestId), /response lost/);
  assert.equal((await new OrcaAdapter(f.root, f.cli).get(request.requestId)).notification, "unknown");
  await f.adapter.notify(request.requestId);
  assert.equal(f.calls.filter(c => c.args[1] === "send").length, 1);
  const [dir] = await readdir(f.root), recordPath = path.join(f.root, dir, "evidence", "record.json");
  const record = JSON.parse(await readFile(recordPath, "utf8")); delete record.origin;
  await writeFile(recordPath, JSON.stringify(record));
  await rm(path.join(f.root, dir, "evidence", "notification.json"));
  assert.equal((await f.adapter.notify(request.requestId)).notification, "pending");
  assert.equal(f.calls.filter(c => c.args[1] === "send").length, 1);
});

test("evidence persistence failure preserves earlier record and blocks notification/handoff", async t => {
  let failurePath;
  const f = await fixture(t, async args => {
    if (args[1] === "worker-show") return receipt("succeeded");
    if (args[1] === "worker-read") { await mkdir(failurePath); return { ok: true, result: { transcript: { messages: [], limited: false } } }; }
  });
  await f.adapter.start(request);
  const [dir] = await readdir(f.root); failurePath = path.join(f.root, dir, "evidence", "status.json");
  await assert.rejects(f.adapter.reconcile(request.requestId));
  assert.ok((await readFile(path.join(f.root, dir, "evidence", "start.json"), "utf8")).includes("ctx_stage1"));
  assert.ok(!f.calls.some(c => c.args[1] === "send"));
});

test("receipt identity changes fail visibly, retaining original exact identities", async t => {
  const f = await fixture(t, args => {
    if (args[1] === "worker-show") { const r = receipt(); r.result.dispatch.id = "ctx_foreign"; return r; }
  });
  await f.adapter.start(request);
  const record = await f.adapter.reconcile(request.requestId);
  assert.equal(record.identity.dispatchId, "ctx_stage1"); assert.equal(record.state.liveness, "unknown");
  assert.match(record.diagnostic, /foreign Dispatch/);
  assert.equal(record.evidence.status.value.result.dispatch.id, "ctx_foreign");
});

test("UTF-8 evidence limits are byte-bounded and explicitly incomplete", () => {
  const result = boundEvidence({ text: "🐋".repeat(10_000) }, 1001);
  assert.ok(Buffer.byteLength(result.text) <= 1001);
  assert.ok(!result.text.includes("�")); assert.equal(result.incomplete, true);
});

test("real CLI process boundary keeps nonzero native JSON receipts, pins local host and sends spec via stdin", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-native-cli-boundary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = path.join(dir, "orca-fixture"), log = path.join(dir, "calls.jsonl");
  await copyFile(path.join(import.meta.dirname, "fixtures", "orca-cli.mjs"), command); await chmod(command, 0o700);
  const cli = orcaCLI({ ...process.env, ORCA_CLI_COMMAND: command, ORCA_TEST_LOG: log }, dir);
  const result = await cli(["orchestration", "worker-start", "--agent", "pi", "--spec-file", "-"], "one assignment");
  assert.equal(result.result.state, "stop_unknown");
  const call = JSON.parse((await readFile(log, "utf8")).trim());
  assert.equal(call.input, "one assignment");
  assert.deepEqual(call.args.slice(-3), ["--environment", "local", "--json"]);
  assert.ok(!call.args.includes("--full"), "start uses the observed public concise receipt");
  await cli(["worktree", "show", "--worktree", "identity:ticket"]);
  const workspaceCall = JSON.parse((await readFile(log, "utf8")).trim().split("\n")[1]);
  assert.ok(!workspaceCall.args.includes("--full"), "worktree show does not support --full");
});

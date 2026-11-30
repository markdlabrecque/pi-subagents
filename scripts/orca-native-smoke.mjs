#!/usr/bin/env node
// PREPARATION ONLY. This script is NOT authorized to run against live Orca yet.
// After separate scoped authorization, invoke each step from the actual coordinator.
import { mkdir, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { OrcaAdapter, orcaCLI, terminalOutcome } from "../orca-transport.ts";

const [step, ...raw] = process.argv.slice(2);
if (!step || step === "--help") {
  console.log("Preparation only: see docs/orca-native-smoke.md. After separate authorization: node scripts/orca-native-smoke.mjs <start|status|stop|release|stage2> --authorize-live --key <unique-key> [--stage 1|2] [--repo id:...] [--base develop]");
  process.exit(0);
}
if (!raw.includes("--authorize-live")) throw Error("No live authorization acknowledged; no CLI or filesystem mutation performed");
const option = (flag, fallback) => { const i = raw.indexOf(flag); return i < 0 ? fallback : raw[i + 1]; };
const key = option("--key"), stage = option("--stage", "1");
if (!/^[a-zA-Z0-9_-]{1,64}$/.test(key ?? "") || !["1", "2"].includes(stage)) throw Error("Supply a unique safe --key and stage 1 or 2");
if (!["start", "status", "stop", "release", "stage2"].includes(step)) throw Error("Unknown step");
const origin = process.env.ORCA_TERMINAL_HANDLE?.trim() || (process.env.ORCA_AGENT_SESSION_ID?.trim() ? `orca_session_id:${process.env.ORCA_AGENT_SESSION_ID.trim()}` : undefined);
if (!origin) throw Error("Run from the genuine authorized Orca coordinator; caller identity is missing");
const cli = orcaCLI(process.env, process.cwd());
const current = await cli(["orchestration", "run-current"]);
if (!current.ok || !current.result?.run?.id) throw Error("No native coordinator-bound Run: do not use this script from a dispatched worker or forge --from");
const stateHome = path.resolve(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"));
const root = path.join(stateHome, "pi-subagents", "native-smoke", key);
// Smoke evidence must not be stored in a temporary directory or source checkout.
const tmp = await realpath(os.tmpdir()), stateReal = await realpath(stateHome).catch(() => stateHome);
const inside = (base, candidate) => candidate === base || candidate.startsWith(base + path.sep);
if (inside(tmp, stateReal) || inside(await realpath(process.cwd()), stateReal)) throw Error("Use durable user state storage outside tmp and the checkout");
const adapter = new OrcaAdapter(path.join(root, "requests"), cli);
const id = n => `native-smoke:${key}:stage${n}`;
const print = record => console.log(JSON.stringify(record, null, 2));
const accepted = (record, n) => {
  const raw = record.evidence?.report?.value?.result;
  let report; try { report = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return false; }
  return report?.provenance === "worker_report" && report.dispatchId === record.identity.dispatchId &&
    report.outcome === "succeeded" && typeof report.body === "string" && report.body.includes(`NATIVE_ORCA_STAGE_${n}_OK`);
};
const prompt = n => `Native owned-Pi smoke stage ${n}. Do not edit, commit, push, merge, deploy, install, change config, delegate or remove any resource. Inspect no credentials. Confirm this task uses this assigned ticket checkout. Report NATIVE_ORCA_STAGE_${n}_OK through the native completion command in your handover preamble, with outcome succeeded only if you can honestly confirm this. Do not run a positional task or open any other session. If reporting or checkout identity is blocked, report failed with the exact blocker. End your turn after the native report.`;
if (step === "start") {
  const repo = option("--repo"), base = option("--base", "develop");
  if (!repo?.startsWith("id:")) throw Error("First launch needs the explicitly authorized --repo id:... selector");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const manifest = { version: 1, key, runId: current.result.run.id, origin, repo, base, model: "openai/gpt-6.1-sol", thinking: "high", createdAt: new Date().toISOString() };
  const handle = await open(path.join(root, "manifest.json"), "wx", 0o600);
  try { await handle.writeFile(JSON.stringify(manifest, null, 2)); await handle.sync(); } finally { await handle.close(); }
  print(await adapter.start({ requestId: id(1), task: prompt(1), origin, runId: manifest.runId, workflowId: key, agentId: "stage1", worktree: "new-child", repo, name: `native-smoke-${key}`, baseBranch: base, model: manifest.model, thinking: manifest.thinking }));
} else {
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  if (manifest.runId !== current.result.run.id || manifest.origin !== origin) throw Error("Use the same authorized originating coordinator and Run; no retargeting");
  if (step === "stage2") {
    const first = await adapter.reconcile(id(1));
    if (first.state.assignment !== "succeeded" || first.state.release !== "released" || ["unknown", "unverifiable"].includes(first.state.liveness) || !first.identity.workspaceSelector || !accepted(first, 1))
      throw Error("Stage 1 needs exact accepted successful report plus proven native release and stable workspace identity; pending/retained/unknown blocks stage 2");
    const second = await adapter.start({ requestId: id(2), task: prompt(2), origin, runId: manifest.runId, workflowId: key, agentId: "stage2", worktree: first.identity.workspaceSelector, model: manifest.model, thinking: manifest.thinking });
    if (second.identity.workspaceId !== first.identity.workspaceId || second.identity.sessionHandle === first.identity.sessionHandle || second.identity.dispatchId === first.identity.dispatchId)
      throw Error("Fresh session or exact ticket checkout reuse unproven; inspect native receipts, do not allocate a replacement");
    print(second);
  } else if (step === "status") {
    const record = await adapter.reconcile(id(stage)); print(record);
    if (record.state.assignment === "succeeded" && !accepted(record, stage)) throw Error("Successful outcome lacks the exact accepted marker/report for this Dispatch; smoke not passed");
  } else {
    const record = await adapter.reconcile(id(stage));
    if (step === "release" && !terminalOutcome(record.state)) throw Error("Unsettled native assignment: inspect/stop explicitly before release");
    print(await adapter.control(id(stage), step));
    print(await adapter.reconcile(id(stage)));
  }
}
console.log(`Evidence: ${root}. Do not delete the checkout or ledger; final cleanup needs separate native authorization.`);

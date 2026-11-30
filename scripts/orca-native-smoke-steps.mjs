// Pure smoke request/control flow: imported by the CLI and cheap local tests.
// Importing this module never calls Orca, creates files or authorizes live work.
import { acceptedTaskReport } from "../orca-transport.ts";

const nonempty = value => typeof value === "string" && Boolean(value.trim());
const tracked = record => record?.submission === "tracked" && record.identity?.host === "local" &&
  ["dispatchId", "sessionHandle", "workspaceId", "workspaceSelector"].every(key => nonempty(record.identity[key])) &&
  record.identity.workspaceSelector.startsWith("identity:") && nonempty(record.identity.workspaceSelector.slice("identity:".length));

export function acceptedSmokeReport(record, stage) {
  const evidence = record.evidence?.report, raw = evidence?.value?.result;
  if (evidence?.incomplete !== false || evidence?.truncated !== false || !acceptedTaskReport(record, evidence)) return false;
  let report; try { report = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return false; }
  return report?.outcome === "succeeded" && typeof report.body === "string" && report.body.includes(`NATIVE_ORCA_STAGE_${stage}_OK`);
}

export async function startSmokeStageTwo(adapter, firstRequestId, request) {
  const first = await adapter.reconcile(firstRequestId);
  if (!tracked(first) || first.state.assignment !== "succeeded" || first.state.release !== "released" ||
      !nonempty(first.state.liveness) || ["unknown", "unverifiable"].includes(first.state.liveness) || !acceptedSmokeReport(first, 1))
    throw Error("Stage 1 needs tracked exact identities, accepted successful report and proven release/liveness; pending/retained/unknown blocks stage 2");
  const second = await adapter.start({ ...request, worktree: first.identity.workspaceSelector });
  if (!tracked(second) || second.identity.workspaceId !== first.identity.workspaceId ||
      second.identity.workspaceSelector !== first.identity.workspaceSelector ||
      second.identity.sessionHandle === first.identity.sessionHandle || second.identity.dispatchId === first.identity.dispatchId)
    throw Error("Fresh session or exact ticket checkout reuse unproven; retain evidence and inspect native receipts, do not retry or allocate a replacement");
  return second;
}

export function smokeFirstRequest(manifest, task) {
  return {
    requestId: `native-smoke:${manifest.key}:stage1`, task, origin: manifest.origin,
    runId: manifest.runId, workflowId: manifest.key, agentId: "stage1",
    worktree: "new-child", repo: manifest.repo, name: `native-smoke-${manifest.key}`,
    baseBranch: manifest.base, model: manifest.model, thinking: manifest.thinking,
    setup: "skip",
  };
}

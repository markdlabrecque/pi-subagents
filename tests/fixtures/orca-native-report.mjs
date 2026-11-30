// Minimal supported native shapes with synthetic values, never live receipts.
export function nativeTaskRow(identity, report = {}) {
  return { id: identity.taskId, run_id: identity.runId, result: JSON.stringify({
    provenance: "worker_report", outcome: "succeeded", messageId: "msg_synthetic_report",
    reportedBy: identity.sessionHandle, completedBy: identity.sessionHandle,
    body: "synthetic accepted report", ...report,
  }) };
}

export function nativeReportRecord() {
  const identity = { host: "local", dispatchId: "ctx_report", taskId: "task_report", runId: "run_report", sessionHandle: "structworker_report" };
  return { identity, state: { assignment: "succeeded" }, evidence: {
    start: { incomplete: false, truncated: false, value: { ok: true, result: {
      dispatchId: identity.dispatchId, taskId: identity.taskId, terminal: identity.sessionHandle,
    } } },
    report: { incomplete: false, truncated: false, value: nativeTaskRow(identity) },
  } };
}

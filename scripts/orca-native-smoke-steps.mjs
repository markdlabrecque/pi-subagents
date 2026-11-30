// Pure smoke request/control flow: imported by the CLI and cheap local tests.
// Importing this module never calls Orca, creates files or authorizes live work.
export function smokeFirstRequest(manifest, task) {
  return {
    requestId: `native-smoke:${manifest.key}:stage1`, task, origin: manifest.origin,
    runId: manifest.runId, workflowId: manifest.key, agentId: "stage1",
    worktree: "new-child", repo: manifest.repo, name: `native-smoke-${manifest.key}`,
    baseBranch: manifest.base, model: manifest.model, thinking: manifest.thinking,
    setup: "skip",
  };
}

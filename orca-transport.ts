import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";

/** Only CLI subprocesses are owned here. Orca owns every agent/runtime resource. */
export type OrcaCLI = (args: string[], input?: string) => Promise<any>;
/** Deliberately independent of Pi's possibly temporary per-session agent dir. */
export function orcaStateRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, ".local", "state");
  return join(state, "pi-subagents", "orca");
}
export function orcaExecutable(env: NodeJS.ProcessEnv, platform = process.platform): string {
  return env.ORCA_CLI_COMMAND || (env.ORCA_DEV_REPO_ROOT ? "orca-dev" : platform === "linux" ? "orca-ide" : "orca");
}
export function orcaCLI(env: NodeJS.ProcessEnv, cwd: string): OrcaCLI {
  const command = orcaExecutable(env);
  return (args, input) => new Promise((resolve, reject) => {
    // The public concise start receipt is surface-independent and has been
    // observed on native structured Pi workers. Full status/read receipts expose
    // projection/custody. Do not assume an unobserved richer launch shape.
    const flags = args[0] === "orchestration" && args[1] !== "worker-start" ? ["--full"] : [];
    const child = execFile(command, [...args, "--environment", "local", "--json", ...flags],
      { env, cwd, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
        // stop_unknown/release_unknown and failed starts legitimately exit nonzero.
        // Preserve their native receipts instead of throwing away stdout.
        try {
          const reply = JSON.parse(stdout);
          if (typeof reply.ok !== "boolean") throw new Error("missing Orca envelope");
          resolve(reply);
        } catch {
          reject(new Error(`${command}: ${error?.message ?? "invalid JSON response"}${stderr ? `: ${stderr.slice(0, 4096)}` : ""}`));
        }
      });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
const string = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const diagnostic = (error: unknown) => String(error).slice(0, 1024);
/** Adapter-owned attribution, never a field invented in the native Task result. */
export interface ReportAttribution {
  source: "adapter-native-task-session"; dispatchId: string; taskId: string; sessionHandle: string;
}
export interface Evidence { value?: any; text?: string; truncated: boolean; incomplete: boolean; attribution?: ReportAttribution; }
/** Bounded capture is NOT secret redaction. Never store full transcripts implicitly. */
export function boundEvidence(value: unknown, limit = 24 * 1024, incomplete = false): Evidence {
  const text = JSON.stringify(value) ?? "null";
  if (Buffer.byteLength(text) <= limit) return { value, truncated: false, incomplete };
  // Drop an incomplete final UTF-8 sequence rather than emitting invalid bytes.
  const bytes = Buffer.from(text); let end = limit;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", 0, end), truncated: true, incomplete: true };
}
export interface NativeIdentity {
  dispatchId?: string; taskId?: string; runId?: string; nativeRequestId?: string;
  workspaceId?: string; workspaceSelector?: string; host: "local";
  sessionHandle?: string; runtimeId?: string; launchReceiptId?: string;
}
export interface NativeState {
  assignment: string; liveness: string; custody: string; release: string;
  resultAvailability: "available" | "pending" | "unavailable";
}
export interface OrcaRequest {
  version: 1; requestId: string; fingerprint: string; origin?: string;
  workflowId?: string; agentId?: string;
  submission: "submitting" | "tracked" | "unknown" | "rejected";
  identity: NativeIdentity; state: NativeState; notification: "pending" | "sent" | "unknown";
  createdAt: string; updatedAt: string; deleted?: true;
  evidence?: Record<string, Evidence>; observations?: Record<string, Evidence>; diagnostic?: string;
  operations?: Record<string, { state: "requested" | "recorded" | "unknown"; nativeRequestId?: string; receipt?: Evidence; diagnostic?: string }>;
}
export interface NativeStart {
  requestId: string; task: string; model?: string; thinking?: string; origin?: string;
  workflowId?: string; agentId?: string;
  worktree: string; repo?: string; name?: string; baseBranch?: string; runId?: string; setup?: "skip";
}
export const terminalOutcome = (state: NativeState) => ["succeeded", "failed", "cancelled", "abandoned", "interrupted"].includes(state.assignment);

const nonblank = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim());
/** Supported controls return result.mutation.requestId. The direct field is only
 * prior adapter/fixture compatibility; present claims must be valid and agree. */
function controlMutationId(result: any): string | undefined {
  const claims: unknown[] = [];
  if (result && Object.hasOwn(result, "mutation")) {
    const mutation = result.mutation;
    if (!mutation || typeof mutation !== "object" || Array.isArray(mutation)) throw new Error("Invalid native control mutation object");
    if (Object.hasOwn(mutation, "requestId")) claims.push(mutation.requestId);
  }
  if (result && Object.hasOwn(result, "requestId")) claims.push(result.requestId);
  if (claims.some(value => !nonblank(value))) throw new Error("Invalid explicit control mutation requestId");
  if (claims.some(value => value !== claims[0])) throw new Error("Conflicting explicit control mutation requestId claims");
  return claims[0] as string | undefined;
}
type ReceiptIdentity = Pick<NativeIdentity, "dispatchId" | "taskId" | "runId" | "sessionHandle" | "workspaceId">;
/** Validate every supported present claim before learning any identity or trusting
 * projection state. Missing/null aliases are not claims; no full shape is required.
 * Used for both status absorption and fresh/migrated report tuple attribution. */
function checkReceiptIdentity(saved: NativeIdentity, r: any): void {
  if (r.projection?.host?.id != null && r.projection.host.id !== saved.host) throw new Error("Foreign execution host in local Orca receipt");
  const claims: [keyof ReceiptIdentity, any[]][] = [
    ["dispatchId", [r.dispatch?.id, r.dispatchId, r.worker?.dispatchId, r.projection?.dispatchId, r.projection?.id]],
    ["taskId", [r.dispatch?.taskId, r.dispatch?.task_id, r.task?.id, r.taskId, r.projection?.taskId]],
    ["runId", [r.dispatch?.runId, r.run?.id, r.runId, r.projection?.runId]],
    ["sessionHandle", [r.worker?.agentTerminalHandle, r.dispatch?.assigneeHandle, typeof r.terminal === "string" ? r.terminal : undefined]],
    // Native address aliases, not input selectors or workspace display labels.
    ["workspaceId", [r.worker?.worktreeId, r.projection?.workspace?.id, r.worktree?.id, typeof r.workspace === "string" ? r.workspace : undefined]],
  ];
  for (const [key, aliases] of claims) {
    const present = aliases.filter(value => value != null);
    if (present.some(value => !nonblank(value))) throw new Error(`Invalid exact ${key} claim`);
    const expected = saved[key] ?? present[0];
    if (present.some(value => value !== expected)) throw new Error(key === "dispatchId" ?
      "Orca returned a foreign Dispatch receipt" : `Orca returned conflicting exact ${key} identities`);
  }
}
/** Bind a Task and reporter to one native Dispatch using an intact native tuple.
 * Concise worker-start and full worker-show are both supported public receipts.
 * Identity fields alone, message IDs and timestamps are not this relation. */
function nativeReportAttribution(record: OrcaRequest): ReportAttribution | undefined {
  const { dispatchId, taskId, sessionHandle } = record.identity;
  if (!nonblank(dispatchId) || !nonblank(taskId) || !nonblank(sessionHandle)) return;
  for (const evidence of [record.evidence?.status, record.evidence?.start]) {
    if (evidence?.incomplete !== false || evidence.truncated !== false || evidence.value?.ok !== true) continue;
    const r = evidence.value.result, d = r?.dispatch;
    if (!r) continue;
    try { checkReceiptIdentity(record.identity, r); } catch { return; }
    const tuple = (d?.id === dispatchId && d.taskId === taskId && d.assigneeHandle === sessionHandle) ||
      (r.dispatchId === dispatchId && r.taskId === taskId && r.terminal === sessionHandle);
    if (tuple) {
      const proof: ReportAttribution = { source: "adapter-native-task-session", dispatchId, taskId, sessionHandle };
      return Buffer.byteLength(JSON.stringify(proof)) <= 1024 ? proof : undefined;
    }
  }
}
function taskReport(task: any): any {
  try { return typeof task?.result === "string" ? JSON.parse(task.result) : task?.result; } catch { return undefined; }
}
/** Structural report validation; callers separately enforce capture completeness.
 * Kept shared with smoke so its gate cannot demand invented native report fields. */
export function acceptedTaskReport(record: OrcaRequest, evidence: Evidence): boolean {
  const task = evidence?.value, { dispatchId, taskId, sessionHandle } = record.identity;
  const report = taskReport(task);
  if (!nonblank(dispatchId) || !nonblank(taskId) || task?.id !== taskId ||
      (task.run_id !== undefined && task.run_id !== record.identity.runId) ||
      report?.provenance !== "worker_report" || report.outcome !== record.state.assignment || !nonblank(report.body)) return false;
  for (const key of ["reportedBy", "completedBy"]) if (Object.hasOwn(report, key) &&
      (!nonblank(sessionHandle) || report[key] !== sessionHandle)) return false;
  // Dispatch-bearing legacy/synthetic receipts remain direct claims; a present
  // but null/empty/foreign Dispatch never falls back to session attribution.
  if (Object.hasOwn(report, "dispatchId")) return report.dispatchId === dispatchId;
  const proof = evidence.attribution ?? nativeReportAttribution(record);
  return nonblank(sessionHandle) && report.reportedBy === sessionHandle && report.completedBy === sessionHandle &&
    proof?.source === "adapter-native-task-session" && proof.dispatchId === dispatchId && proof.taskId === taskId && proof.sessionHandle === sessionHandle;
}

/** No screen/exit-code inference; keep native outcome, liveness and custody separate. */
export function mapNativeState(result: any, previous?: NativeState): NativeState {
  const projection = result?.projection;
  return {
    assignment: string(projection?.outcome) ?? previous?.assignment ?? "unknown",
    liveness: string(projection?.liveness?.verdict) ?? "unknown",
    custody: string(projection?.resource?.state) ?? string(result?.terminalResource?.ownershipState) ?? "unknown",
    release: string(projection?.resource?.releaseState) ?? string(result?.terminalResource?.releaseState) ?? "unknown",
    resultAvailability: previous?.resultAvailability ?? "pending",
  };
}
function absorb(record: OrcaRequest, reply: any) {
  const r = reply?.result;
  if (!r) return;
  checkReceiptIdentity(record.identity, r);
  // Preserve existing supported learning positions; validation of an alias alone
  // does not add a richer launch/recovery receipt shape.
  const dispatchId = string(r.dispatch?.id) ?? string(r.dispatchId) ?? string(r.worker?.dispatchId);
  const taskId = string(r.dispatch?.taskId) ?? string(r.task?.id) ?? string(r.taskId) ?? string(r.projection?.taskId);
  const runId = string(r.dispatch?.runId) ?? string(r.run?.id) ?? string(r.runId) ?? string(r.projection?.runId);
  const sessionHandle = string(r.worker?.agentTerminalHandle) ?? string(r.dispatch?.assigneeHandle) ?? string(r.terminal);
  const workspaceId = string(r.worker?.worktreeId) ?? string(r.projection?.workspace?.id) ?? string(r.worktree?.id) ?? string(r.workspace);
  // All checks precede mutation, including newly learned IDs on partial receipts.
  for (const [key, value] of Object.entries({ dispatchId, taskId, runId, sessionHandle, workspaceId }))
    if (value) (record.identity as any)[key] = value;
  record.identity.runtimeId ??= string(reply?._meta?.runtimeId);
  record.state = mapNativeState(r, record.state);
  if (record.identity.dispatchId) record.submission = "tracked";
}

/** Atomic, private durable bookkeeping, NOT a workspace/process manager.
 * Exclusive request/operation reservations prevent duplicate native mutations even
 * across processes. Independent evidence snapshots permit restart reconciliation
 * without stealing locks or resubmitting interrupted operations.
 */
export class OrcaAdapter {
  readonly root: string;
  private readonly cli: OrcaCLI;
  constructor(root: string, cli: OrcaCLI) { this.root = root; this.cli = cli; }
  private directory(id: string) { return join(this.root, hash(id)); }
  private queues = new Map<string, Promise<unknown>>();
  private recoveryFile(name: string) { return name === "deleted.json" || /^recovery-[a-f0-9]{64}\.json$/.test(name); }
  private async jsonIn(dir: string, name: string): Promise<any> {
    // Read old flat ledgers, but never publish ordinary evidence there again.
    const paths = this.recoveryFile(name) ? [join(dir, name)] : [join(dir, "evidence", name), join(dir, name)];
    for (const path of paths) {
      try { return JSON.parse(await readFile(path, "utf8")); }
      catch (error: any) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
    }
  }
  private async json(id: string, name: string): Promise<any> { return this.jsonIn(this.directory(id), name); }
  private async reservation(id: string, name: string): Promise<any> {
    try {
      const value = await this.json(id, name);
      if (value === undefined || (value && typeof value.state === "string")) return value;
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    // An existing incomplete reservation is an unknown attempt, never admission
    // to repeat a side effect. Keep the otherwise valid request readable.
    return { state: "unknown", receipt: boundEvidence({ diagnostic: `Incomplete ${name}; side effect remains reserved` }, 4096, true) };
  }
  private async write(id: string, name: string, value: unknown, exclusive = false) {
    const dir = this.directory(id), recovery = this.recoveryFile(name);
    if (!recovery && await this.json(id, "deleted.json")) throw new Error("Evidence deleted; durable handoff blocked");
    if (!recovery) {
      // A completed deletion replaces this directory with a permanent empty file.
      // Neither a delayed mkdir/open nor rename/link can cross that filesystem fence.
      try { await mkdir(join(dir, "evidence"), { mode: 0o700 }); }
      catch (error: any) { if (error.code !== "EEXIST") throw error; }
      // Flat-layout reservations still suppress effects during lazy layout adoption.
      if (exclusive) {
        try { await lstat(join(dir, name)); throw Object.assign(Error("Existing legacy reservation"), { code: "EEXIST" }); }
        catch (error: any) { if (error.code !== "ENOENT") throw error; }
      }
    }
    const target = join(dir, ...(recovery ? [] : ["evidence"]), name);
    const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.next`;
    const file = await open(temp, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
    // Publish only complete JSON, with atomic no-replace admission for reservations.
    try { if (exclusive) await link(temp, target); else await rename(temp, target); }
    finally { if (exclusive) await unlink(temp); }
    if (!recovery && await this.json(id, "deleted.json")) {
      await unlink(target).catch((error: any) => { if (error.code !== "ENOENT") throw error; });
      throw new Error("Evidence deleted concurrently; durable handoff blocked");
    }
    for (const path of new Set([dirname(target), dir, this.root])) {
      const directory = await open(path, "r"); try { await directory.sync(); } finally { await directory.close(); }
    }
  }
  private async remember(record: OrcaRequest) {
    // Monotonic identity-only fragments survive deletion racing a native reply.
    // Never put task text, output, routing origins or raw receipts in these files.
    const operations = Object.fromEntries(Object.entries(record.operations ?? {})
      .filter(([, op]) => op.nativeRequestId).map(([action, op]) => [action, { nativeRequestId: op.nativeRequestId }]));
    if (Object.keys(record.identity).every(key => key === "host") && !Object.keys(operations).length) return;
    const recovery = { identity: record.identity, operations };
    await this.write(record.requestId, `recovery-${hash(canonical(recovery))}.json`, recovery);
  }
  private async recover(record: OrcaRequest): Promise<OrcaRequest> {
    for (const name of await readdir(this.directory(record.requestId))) if (/^recovery-[a-f0-9]{64}\.json$/.test(name)) {
      const recovery = await this.json(record.requestId, name);
      if (!recovery) continue;
      for (const [key, value] of Object.entries(recovery.identity)) {
        const old = record.identity[key as keyof NativeIdentity];
        if (old && old !== value) throw new Error(`Conflicting exact recovery ${key}`);
        if (value) (record.identity as any)[key] = value;
      }
      for (const [action, op] of Object.entries(recovery.operations) as [string, { nativeRequestId: string }][]) {
        if (!["stop", "release"].includes(action) || typeof op?.nativeRequestId !== "string" || !op.nativeRequestId.trim())
          throw new Error("Invalid exact operation recovery identity");
        record.operations ??= {};
        const previous = record.operations[action];
        if (previous?.nativeRequestId && previous.nativeRequestId !== op.nativeRequestId)
          throw new Error(`Conflicting exact recovery ${action} nativeRequestId`);
        // A saved mutation ID is actionable recovery metadata, not proof that
        // the guarded action stopped/released anything. Preserve state/receipt.
        record.operations[action] = { ...(previous ?? { state: "unknown" }), nativeRequestId: op.nativeRequestId };
      }
    }
    if (record.identity.dispatchId) record.submission = "tracked";
    return record;
  }
  private async save(record: OrcaRequest, name = "record.json") {
    await this.remember(record);
    record.updatedAt = new Date().toISOString();
    if (name !== "deleted.json" && await this.json(record.requestId, "deleted.json")) throw new Error("Evidence deleted concurrently; handoff blocked");
    await this.write(record.requestId, name, record);
  }
  async get(id: string): Promise<OrcaRequest> {
    const deleted = await this.json(id, "deleted.json"); if (deleted) return this.recover(deleted);
    const record: OrcaRequest | undefined = await this.json(id, "record.json");
    if (!record) throw new Error(`No complete record for ${id}; an interrupted reservation is unresolved, not permission to resubmit`);
    for (const name of ["start.json", "status.json"]) {
      const next = await this.json(id, name);
      if (next && !(record.identity.dispatchId && !next.identity?.dispatchId)) {
        record.identity = { ...record.identity, ...next.identity };
        record.state = next.state; record.submission = next.submission;
        record.evidence = { ...record.evidence, ...next.evidence };
        record.observations = { ...record.observations, ...next.observations };
        record.diagnostic = next.diagnostic; record.updatedAt = next.updatedAt;
      }
    }
    const cancellation = await this.json(id, "cancellation.json");
    if (cancellation) { record.evidence ??= {}; record.evidence.cancellation = boundEvidence(cancellation, 4096, cancellation.state === "pending_identity"); }
    for (const action of ["stop", "release"]) {
      const operation = await this.reservation(id, `operation-${action}.json`);
      if (operation) { record.operations ??= {}; record.operations[action] = operation; }
    }
    const notification = await this.reservation(id, "notification.json");
    if (notification) {
      record.notification = notification.state;
      if (notification.receipt) { record.evidence ??= {}; record.evidence.notification = notification.receipt; }
    }
    // Captures are independent, immutable quality slots. A stale cross-instance
    // status writer cannot replace them with an expired source or another attempt.
    for (const kind of ["output", "report"]) for (let grade = 0; grade < (kind === "output" ? 3 : 2); grade++) {
      const capture = await this.json(id, `capture-${kind}-${grade}.json`);
      if (capture) { record.evidence ??= {}; record.evidence[kind] = capture; record.state.resultAvailability = "available"; }
    }
    // A completed deletion wins over concurrently finishing readers/writers.
    return this.recover(await this.json(id, "deleted.json") ?? record);
  }
  async list(): Promise<OrcaRequest[]> {
    let names: string[];
    try { names = await readdir(this.root); } catch (error: any) { if (error.code === "ENOENT") return []; throw error; }
    return Promise.all(names.filter(n => /^[a-f0-9]{64}$/.test(n)).map(async n => {
      try {
        const record = await this.jsonByDirectory(n);
        return record;
      }
      catch { return { version: 1, requestId: `unresolved-reservation:${n}`, submission: "unknown", diagnostic: "Interrupted durable reservation; do not relaunch" } as OrcaRequest; }
    }));
  }
  private async jsonByDirectory(name: string): Promise<OrcaRequest> {
    const dir = join(this.root, name);
    const record = await this.jsonIn(dir, "deleted.json") ?? await this.jsonIn(dir, "record.json");
    return this.get(record.requestId);
  }
  private async locked<T>(id: string, action: () => Promise<T>): Promise<T> {
    const prior = this.queues.get(id) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(action);
    this.queues.set(id, next);
    try { return await next; } finally { if (this.queues.get(id) === next) this.queues.delete(id); }
  }
  async start(start: NativeStart): Promise<OrcaRequest> {
    if (!start.requestId?.trim() || !start.task?.trim()) throw new Error("Orca requires requestId and a nonblank task");
    if (!start.origin?.trim()) throw new Error("Orca requires an exact originating orchestrator identity");
    if (!["new-child", "new-top-level"].includes(start.worktree) && !/^(identity:|id:|folder:)/.test(start.worktree))
      throw new Error("Orca requires a new worktree request or exact identity:/id:/folder: selector; current, names and branches are not exact identities");
    const allocation = start.worktree.startsWith("new-");
    if (allocation && !/^id:.+/.test(start.repo ?? "")) throw new Error("New ticket allocation requires an explicit Orca repo id: selector");
    if (start.setup !== undefined && start.setup !== "skip") throw new Error("Native Orca setup supports only explicit skip or omitted native defaults");
    if (!allocation && (start.repo || start.name || start.baseBranch || start.setup !== undefined)) throw new Error("Creation options cannot accompany an existing exact workspace");
    if (start.thinking && !start.model) throw new Error("Native Orca thinking requires an explicit provider/model");
    if (start.runId !== undefined && !nonblank(start.runId)) throw new Error("Native Orca runId requires a nonblank exact Run identity");
    // Origin is captured routing metadata, not a caller-supplied execution parameter.
    const fingerprint = hash(canonical({ ...start, origin: undefined }));
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    try { await mkdir(this.directory(start.requestId), { mode: 0o700 }); }
    catch (error: any) {
      if (error.code !== "EEXIST") throw error;
      const record = await this.get(start.requestId);
      if (record.fingerprint !== fingerprint) throw new Error("requestId already belongs to different parameters");
      return record; // Replay is retrieval, including tombstones, never a new mutation.
    }
    const now = new Date().toISOString();
    const record: OrcaRequest = { version: 1, requestId: start.requestId, fingerprint, origin: start.origin,
      workflowId: start.workflowId, agentId: start.agentId, submission: "submitting",
      identity: { host: "local", ...(start.runId === undefined ? {} : { runId: start.runId }) }, state: mapNativeState(undefined), notification: "pending", createdAt: now, updatedAt: now, evidence: {} };
    // Persist intent BEFORE any native mutation. Failure leaves the reservation in place.
    await this.save(record);
    await this.locked(start.requestId, async () => {
      const args = ["orchestration", "worker-start", "--agent", "pi", "--spec-file", "-", "--from", start.origin!, "--worktree", start.worktree];
      for (const [flag, value] of [["--repo", start.repo], ["--name", start.name], ["--base-branch", start.baseBranch],
        ["--model", start.model], ["--effort", start.thinking], ["--run", start.runId], ["--setup", start.setup]]) if (value) args.push(flag!, value);
      try {
        if (!allocation) {
          const workspace = await this.cli(["worktree", "show", "--worktree", start.worktree]);
          const exact = workspace.result?.worktree;
          if (!workspace.ok || exact?.hostId !== "local" || !exact.id || !exact.identity?.key) {
            record.submission = "rejected";
            record.evidence!.workspace = boundEvidence(workspace, 8192);
            record.diagnostic = "Exact local workspace preflight failed; no worker-start was attempted";
            await this.save(record, "start.json"); return record;
          }
          record.identity.workspaceId = exact.id;
          record.identity.workspaceSelector = `identity:${exact.identity.key}`;
          args[args.indexOf("--worktree") + 1] = record.identity.workspaceSelector;
        }
        const reply = await this.cli(args, start.task);
        // Only explicit native mutation IDs are actionable. An envelope ID is
        // retained separately and never silently used with --retry-request.
        record.evidence!.start = boundEvidence(reply);
        absorb(record, reply);
        record.identity.launchReceiptId = string(reply?.id);
        record.identity.nativeRequestId = string(reply?.result?.requestId);
        if (!record.identity.dispatchId) record.submission = "unknown";
        if (reply.ok === false) record.diagnostic = "Orca refused or could not confirm the start; inspect the native receipt";
        await this.save(record, "start.json"); // Preserve launch identities before further read-only resolution.
        if (allocation && record.identity.workspaceId) {
          const workspace = await this.cli(["worktree", "show", "--worktree", `id:${record.identity.workspaceId}`]);
          const exact = workspace.result?.worktree;
          record.evidence!.workspace = boundEvidence(workspace, 8192);
          if (workspace.ok && exact?.hostId === "local" && exact.id === record.identity.workspaceId && exact.identity?.key)
            record.identity.workspaceSelector = `identity:${exact.identity.key}`;
          else record.diagnostic = "Worker tracked, but stable workspace identity remains unresolved; do not allocate another ticket checkout";
        }
      } catch (error) {
        record.submission = record.identity.dispatchId ? "tracked" : "unknown"; record.diagnostic = diagnostic(error);
        record.evidence!.error = boundEvidence({ error: String(error) }, 4096, true);
      }
      await this.save(record, "start.json"); // Failure blocks handoff; surviving .next files remain for recovery.
      return record;
    });
    await this.honorCancellation(start.requestId);
    return this.get(start.requestId);
  }
  private async honorCancellation(id: string) {
    const record = await this.get(id), intent = await this.json(id, "cancellation.json");
    if (record.deleted || !record.identity.dispatchId || !intent || !["pending_identity", "requested"].includes(intent.state)) return;
    // The existing intent is authorization, not a retry. Cross-instance exclusive
    // stop admission is authoritative even when its receipt remains unknown.
    const stopped = await this.control(id, "stop");
    if (stopped.operations?.stop) await this.write(id, "cancellation.json", {
      ...intent, dispatchId: record.identity.dispatchId, state: "stop_reserved",
    });
  }
  private async capture(record: OrcaRequest, kind: "output" | "report", evidence: Evidence, grade: number) {
    try { await this.write(record.requestId, `capture-${kind}-${grade}.json`, evidence, true); }
    catch (error: any) { if (error.code !== "EEXIST") throw error; }
  }
  private usableOutput(record: OrcaRequest, output: any) {
    if (output?.ok !== true || !output.result || typeof output.result !== "object" || Array.isArray(output.result) || output.result.available === false) return false;
    try { checkReceiptIdentity(record.identity, output.result); return true; }
    catch { return false; }
  }
  private async hasCapture(id: string, kind: "output" | "report") {
    for (let grade = 0; grade < (kind === "output" ? 3 : 2); grade++) if (await this.json(id, `capture-${kind}-${grade}.json`)) return true;
    return false;
  }
  private async retain(record: OrcaRequest) {
    const output = record.evidence?.output, report = record.evidence?.report;
    const legacyClip = output?.truncated && output.text && !record.observations?.output;
    // Migrate snapshots only when no independent capture exists. Never promote
    // an earlier in-progress capture merely because the latest outcome changed.
    if (output && (this.usableOutput(record, output.value) || legacyClip) && !await this.hasCapture(record.requestId, "output"))
      await this.capture(record, "output", output, legacyClip ? 0 : terminalOutcome(record.state) ? (output.incomplete ? 1 : 2) : 0);
    if (report && acceptedTaskReport(record, report) && !await this.hasCapture(record.requestId, "report")) {
      if (!Object.hasOwn(taskReport(report.value), "dispatchId")) report.attribution ??= nativeReportAttribution(record);
      await this.capture(record, "report", report, report.incomplete ? 0 : 1);
    }
  }
  async reconcile(id: string): Promise<OrcaRequest> {
    await this.honorCancellation(id);
    return this.locked(id, async () => {
      const record = await this.get(id);
      if (record.deleted) return record;
      record.evidence ??= {}; record.observations ??= {};
      // Also migrate surviving valid evidence from pre-capture snapshots before
      // making any refresh that could see native retention expiry.
      await this.retain(record);
      if (!record.identity.dispatchId && record.identity.nativeRequestId) {
        const receipt = await this.cli(["orchestration", "request-show", "--request", record.identity.nativeRequestId]);
        record.evidence.request = boundEvidence(receipt, 24 * 1024, !receipt.ok);
        // request-show is read-only; absent/pending never authorizes a new start.
        // Keep the exact request receipt available for explicit recovery; never
        // invent an absent Dispatch or rerun the original mutation.
        record.diagnostic = "Submission unresolved; inspect request receipt and recover an exact native Dispatch explicitly";
      }
      if (!record.identity.dispatchId) { await this.save(record, "status.json"); return record; }
      const captures: { kind: "output" | "report"; evidence: Evidence; grade: number }[] = [];
      delete record.observations.error; delete record.diagnostic;
      const sourceFailure = (source: "status" | "output" | "report", error: unknown) => {
        const failure = boundEvidence({ available: false, source, error: String(error) }, 4096, true);
        record.diagnostic = `${source}: ${diagnostic(error)}`;
        record.evidence!.error = failure; record.observations!.error = failure;
        if (source === "status") record.state.liveness = "unknown";
        else {
          record.observations![source] = failure; record.evidence![source] ??= failure;
          if (source === "output") record.state.resultAvailability = "unavailable";
        }
      };
      let validatedStatus = false;
      try {
        const reply = await this.cli(["orchestration", "worker-show", "--dispatch", record.identity.dispatchId]);
        record.evidence.status = boundEvidence(reply, 24 * 1024, !reply.ok);
        record.observations.status = record.evidence.status;
        if (!reply.ok) throw new Error(JSON.stringify(reply.error ?? reply));
        absorb(record, reply); validatedStatus = true;
      } catch (error) { sourceFailure("status", error); }
      if (validatedStatus) {
        try {
          const output = await this.cli(["orchestration", "worker-read", "--dispatch", record.identity.dispatchId, "--source", "auto", "--limit", "40"]);
          const usable = this.usableOutput(record, output);
          const captured = boundEvidence(output, 24 * 1024, !usable || !terminalOutcome(record.state) || !Array.isArray(output.result?.transcript?.messages) || Boolean(output.result?.transcript?.limited || output.result?.cursor || output.result?.warnings?.length));
          record.observations.output = captured;
          record.evidence.output ??= captured;
          if (usable) captures.push({ kind: "output", evidence: captured, grade: terminalOutcome(record.state) ? (captured.incomplete ? 1 : 2) : 0 });
          record.state.resultAvailability = usable ? "available" : "unavailable";
        } catch (error) { sourceFailure("output", error); }
        // Accepted Task results are independent of transcript transport. Only
        // validated native status supplies the outcome used for exact matching.
        if (record.identity.runId && terminalOutcome(record.state)) {
          try {
            const tasks = await this.cli(["orchestration", "task-list", "--run", record.identity.runId]);
            const rows = tasks.result?.tasks;
            const task = Array.isArray(rows) ? rows.find((t: any) => t.id === record.identity.taskId) : undefined;
            // Validate the intact row before local clipping; retain the raw row
            // unchanged and checkpoint only our separately labelled attribution.
            const exactReport = tasks.ok && acceptedTaskReport(record, { value: task, incomplete: false, truncated: false });
            const attribution = exactReport && !Object.hasOwn(taskReport(task), "dispatchId") ? nativeReportAttribution(record) : undefined;
            const report = boundEvidence(task ?? { available: false, diagnostic: "Exact Task result unavailable", receipt: tasks },
              16 * 1024 - (attribution ? Buffer.byteLength(JSON.stringify(attribution)) : 0), !exactReport);
            if (attribution) report.attribution = attribution;
            record.observations.report = report;
            record.evidence.report ??= report;
            if (exactReport) captures.push({ kind: "report", evidence: report, grade: report.incomplete ? 0 : 1 });
          } catch (error) { sourceFailure("report", error); }
        }
      }
      // Persistence failures are not native-read errors: propagate them to block
      // automatic handoff, retaining earlier captures and exact start identities.
      for (const capture of captures) await this.capture(record, capture.kind, capture.evidence, capture.grade);
      await this.save(record, "status.json");
      return this.get(id);
    });
  }
  async cancel(id: string): Promise<OrcaRequest> {
    const record = await this.get(id);
    if (record.deleted) throw new Error("Evidence deleted; use exact native identities for authorized recovery");
    await this.write(id, "cancellation.json", { requestedAt: new Date().toISOString(), dispatchId: record.identity.dispatchId,
      state: record.identity.dispatchId ? "requested" : "pending_identity" });
    if (record.identity.dispatchId) await this.control(id, "stop");
    return this.reconcile(id);
  }
  /** Relay exact guarded stop/release. No inference from exit status, no worktree cleanup. */
  async control(id: string, action: "stop" | "release"): Promise<OrcaRequest> {
    return this.locked(id, async () => {
      const record = await this.get(id);
      if (record.deleted) throw new Error("Evidence deleted; use retained exact native identities for authorized recovery");
      if (!record.identity.dispatchId) throw new Error("Submission unresolved: no exact Dispatch to control");
      record.operations ??= {};
      const target = `operation-${action}.json`;
      try { await this.write(id, target, { state: "unknown" }, true); }
      catch (error: any) { if (error.code === "EEXIST") return this.get(id); throw error; }
      record.operations[action] = { state: "requested" };
      try {
        const receipt = await this.cli(["orchestration", `worker-${action}`, "--dispatch", record.identity.dispatchId]);
        record.operations[action] = { state: "recorded", receipt: boundEvidence(receipt) };
        try {
          checkReceiptIdentity(record.identity, receipt.result ?? {});
          record.operations[action].nativeRequestId = controlMutationId(receipt.result);
        }
        catch (error) {
          record.operations[action].state = "unknown";
          record.operations[action].diagnostic = diagnostic(error);
        }
        // Retain native stop/release receipts verbatim. Only worker-show projection
        // supplies fresh state; success/retained/pending exit codes are not proof.
      } catch (error) {
        record.operations[action] = { state: "unknown", receipt: boundEvidence({ error: String(error) }, 4096, true) };
      }
      await this.remember(record);
      await this.write(id, target, record.operations[action]); return this.get(id);
    });
  }
  /** Native worker_done already notifies the origin immediately. This is a durable
   * adapter evidence-ready notification, only AFTER evidence persistence succeeds. */
  async notify(id: string): Promise<OrcaRequest> {
    return this.locked(id, async () => {
      const record = await this.get(id);
      if (record.deleted || !terminalOutcome(record.state) || record.notification !== "pending" || !record.origin) return record;
      if (!await this.hasCapture(id, "output") && !await this.hasCapture(id, "report")) return record;
      try { await this.write(id, "notification.json", { state: "unknown" }, true); }
      catch (error: any) { if (error.code === "EEXIST") return this.get(id); throw error; }
      record.notification = "unknown";
      const receipt = await this.cli(["orchestration", "send", "--to", record.origin, "--type", "status", "--subject", "Subagent evidence ready",
        "--body", `Request ${record.requestId}: ${record.state.assignment}; retrieve with subagent action result, transport orca, requestId. Checkout retained; no next stage was launched.`]);
      record.evidence ??= {}; record.evidence.notification = boundEvidence(receipt, 4096);
      if (receipt.ok) record.notification = "sent";
      await this.write(id, "notification.json", { state: record.notification, receipt: record.evidence.notification }); return this.get(id);
    });
  }
  async deleteEvidence(id: string): Promise<OrcaRequest> {
    return this.locked(id, async () => {
      const record = await this.get(id);
      // Keep only admission hash and exact recovery identities/state. No age pruning.
      const tombstone: OrcaRequest = { version: 1, requestId: record.requestId, fingerprint: record.fingerprint,
        identity: record.identity, state: record.state, submission: record.submission, notification: record.notification,
        createdAt: record.createdAt, updatedAt: record.updatedAt, deleted: true };
      await this.save(tombstone, "deleted.json");
      const dir = this.directory(id), evidence = join(dir, "evidence");
      try {
        for (const name of await readdir(evidence)) await rm(join(evidence, name), { recursive: true, force: true });
        // Directory-only removal must NEVER unlink an already published fence,
        // including when two deletion calls overlap. ENOTEMPTY blocks completion.
        await rmdir(evidence);
      } catch (error: any) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
      let fence;
      try { fence = await open(evidence, "wx", 0o600); }
      catch (error: any) {
        if (error.code !== "EEXIST" || !(await lstat(evidence)).isFile()) throw error;
        fence = await open(evidence, "r");
      }
      try { await fence.sync(); } finally { await fence.close(); }
      for (const name of await readdir(dir)) if (name !== "evidence" && name !== "deleted.json" && !name.startsWith("recovery-"))
        await unlink(join(dir, name)).catch((error: any) => { if (error.code !== "ENOENT") throw error; });
      const directory = await open(dir, "r"); try { await directory.sync(); } finally { await directory.close(); }
      return this.get(id);
    });
  }
}

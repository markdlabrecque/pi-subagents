import * as crypto from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { discoverAgents, type AgentConfig, type AgentScope } from "./agents.ts";
import { renderAgentGrid, type AgentCard } from "./widget-layout.ts";
import { createAgentActivity } from "./activity.ts";
import { HERDR_DELEGATION_TOOLS, READ_ONLY_TOOLS } from "./child-guard.ts";
import { herdrStopProved, runHerdrWorker, type HerdrRecovery } from "./herdr-transport.ts";

const MAX_TASKS = 8;
const MAX_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_CAP = 50 * 1024;
const FAILED_RETENTION_MS = 24 * 60 * 60_000;
const CHILD_GUARD = path.join(import.meta.dirname, "child-guard.ts");
const MAX_TOKENS_OVERRIDE = path.join(import.meta.dirname, "max-tokens-override.ts");
const RUN_ROOT = path.join(os.tmpdir(), "pi-subagents");
const WORKFLOW_ROOT = path.join(getAgentDir(), "runtime", "subagent-workflows");
const workflowMutations = new Map<string, Promise<void>>();
async function mutateWorkflow<T>(workflowId: string, operation: () => Promise<T>): Promise<T> {
  const prior = workflowMutations.get(workflowId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const queued = prior.then(() => current);
  workflowMutations.set(workflowId, queued);
  await prior;
  try { return await operation(); }
  finally {
    release();
    if (workflowMutations.get(workflowId) === queued) workflowMutations.delete(workflowId);
  }
}

type Status = "queued" | "running" | "done" | "failed" | "aborted";
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
interface TaskSpec { agent: string; task: string; cwd: string; model?: string; thinking?: ThinkingLevel; maxTokens?: number; workflowId?: string; agentId?: string; }

export function normalizeMaxTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Per-call wins; resumed workflow settings remain stable ahead of profile defaults. */
export function resolveMaxTokens(input: { perCall?: unknown; existing?: unknown; profile?: unknown }): number | undefined {
  return normalizeMaxTokens(input.perCall)
    ?? normalizeMaxTokens(input.existing)
    ?? normalizeMaxTokens(input.profile);
}

export function clampMaxTokens(maxTokens: unknown, modelMaxTokens: unknown): number | undefined {
  const requested = normalizeMaxTokens(maxTokens);
  if (requested === undefined) return undefined;
  const modelLimit = normalizeMaxTokens(modelMaxTokens);
  return modelLimit === undefined ? requested : Math.min(requested, modelLimit);
}
function modelMaxTokens(ctx: ExtensionContext, selectedModel?: string): number | undefined {
  const slash = selectedModel?.indexOf("/") ?? -1;
  if (slash > 0) return normalizeMaxTokens(ctx.modelRegistry.find(selectedModel!.slice(0, slash), selectedModel!.slice(slash + 1))?.maxTokens);
  return normalizeMaxTokens(ctx.model?.maxTokens);
}
/** Settle a failed attempt without charging its pre-start idle interval twice. */
export function settleExceptionalWorkflowTiming(record: { activeRunMs?: number; idleWaitingMs?: number; lastEndedAt?: string }, startedAt: number | undefined, endedAt: number, attemptPersisted: boolean): boolean {
  if (startedAt === undefined) return false;
  if (!attemptPersisted && record.lastEndedAt) record.idleWaitingMs = (record.idleWaitingMs ?? 0) + Math.max(0, startedAt - Date.parse(record.lastEndedAt));
  record.activeRunMs = (record.activeRunMs ?? 0) + Math.max(0, endedAt - startedAt);
  return true;
}
interface ActiveTask extends TaskSpec {
  id: string; status: Status; startedAt?: number; currentTool?: string; currentToolStartedAt?: number; modelUsed?: string; thinkingUsed?: ThinkingLevel;
  maxTokens?: number; contextTokens: number; output?: string; reason?: string; sessionDir?: string;
}
interface RunResult extends ActiveTask { exitCode: number; usage: { input: number; output: number; cost: number; turns: number }; }
interface Details { mode: "single" | "parallel" | "chain" | "workflow" | "management"; results: RunResult[]; workflows?: WorkflowRecord[]; jobId?: string; }
interface WorkflowAgentRecord {
  workflowId: string; agentId: string; profile: string; builtin?: true; sessionDir: string; sessionFile?: string;
  status: Status; model?: string; thinking: ThinkingLevel; maxTokens?: number; cwd: string; createdAt: string; updatedAt: string;
  ownerId: string; lastTask?: string; lastResult?: string; reason?: string; herdrRecovery?: HerdrRecovery;
  /** Cumulative child execution only; idle time between workflow dispatches is separate. */
  activeRunMs?: number; idleWaitingMs?: number; lastEndedAt?: string;
}
interface WorkflowRecord { workflowId: string; runDir: string; agents: Record<string, WorkflowAgentRecord>; createdAt: string; updatedAt: string; }
const safeId = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, "_");
const workflowDir = (workflowId: string) => path.join(WORKFLOW_ROOT, safeId(workflowId));
const workflowRecordPath = (workflowId: string) => path.join(workflowDir(workflowId), "workflow.json");
async function requireHerdrStopped(agent: WorkflowAgentRecord | undefined): Promise<void> {
  const proof = agent?.herdrRecovery;
  if (proof && !await herdrStopProved(proof)) {
    const target = proof.backend === "core" ? `terminal ${proof.name}` : `pane ${proof.paneId} (${proof.name})`;
    throw new Error(`Herdr stop unconfirmed for ${agent.workflowId}/${agent.agentId}: ${target}. Verify the named worker and quit its Pi session gracefully, then retry. No stale terminal or pane ID will be closed automatically.`);
  }
}
const discardHerdrProof = (proof: HerdrRecovery | undefined) => proof ? fs.promises.rm(proof.dir, { recursive: true, force: true }).catch(() => {}) : undefined;
async function readWorkflow(workflowId: string): Promise<WorkflowRecord | undefined> {
  try { return JSON.parse(await fs.promises.readFile(workflowRecordPath(workflowId), "utf8")); }
  catch (error: any) { if (error.code === "ENOENT") return undefined; throw error; }
}
async function writeWorkflow(record: WorkflowRecord): Promise<void> {
  const dir = workflowDir(record.workflowId); await fs.promises.mkdir(dir, { recursive: true });
  record.updatedAt = new Date().toISOString(); const target = workflowRecordPath(record.workflowId); const temp = `${target}.${process.pid}.tmp`;
  await fs.promises.writeFile(temp, JSON.stringify(record, null, 2)); await fs.promises.rename(temp, target);
}
async function listWorkflows(workflowId?: string): Promise<WorkflowRecord[]> {
  if (workflowId) { const one = await readWorkflow(workflowId); return one ? [one] : []; }
  await fs.promises.mkdir(WORKFLOW_ROOT, { recursive: true });
  const records = await Promise.all((await fs.promises.readdir(WORKFLOW_ROOT)).map(readWorkflow));
  return records.filter((r): r is WorkflowRecord => Boolean(r));
}

const TRANSPORTS = ["headless", "herdr-tab"] as const;
type Transport = (typeof TRANSPORTS)[number];
async function resolveTransport(override: Transport | undefined, agentDir: string): Promise<Transport> {
  const file = path.join(agentDir, "subagents.json");
  let transport: Transport = "headless";
  try {
    const raw = await fs.promises.readFile(file, "utf8").catch(async error => {
      if (error.code !== "ENOENT") throw error;
      // A broken symlink is a present but unreadable config, not a missing config.
      const entry = await fs.promises.lstat(file).catch(statError => {
        if (statError.code !== "ENOENT") throw statError;
      });
      if (entry) throw error;
    });
    if (raw !== undefined) {
      const config = JSON.parse(raw);
      if (!config || typeof config !== "object" || Object.keys(config).length !== 1 || !TRANSPORTS.includes(config.defaultTransport)) {
        throw new Error('expected {"defaultTransport":"headless"|"herdr-tab"}');
      }
      transport = config.defaultTransport;
    }
  } catch (error) {
    throw new Error(`Invalid subagent transport config at ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (override !== undefined && !TRANSPORTS.includes(override)) throw new Error("Invalid subagent transport override");
  return override ?? transport;
}

const legacyAgent = Type.Optional(Type.String({ description: "Deprecated: omit agent unless PI_SUBAGENT_PROFILES=1" }));
const taskSchema = (profiles: boolean) => Type.Object({
  agent: profiles ? Type.String({ description: "Exact agent profile name" }) : legacyAgent,
  ...(!profiles ? {
    agentScope: Type.Optional(Type.Unknown({ description: "Deprecated: profile mode only" })),
    confirmProjectAgents: Type.Optional(Type.Unknown({ description: "Deprecated: profile mode only" })),
  } : {}),
  task: Type.String({ description: "Specific delegated instruction" }),
  cwd: Type.String({ pattern: "\\S", description: "Required working directory. Child settings and tools are loaded from this directory." }),
  model: Type.Optional(Type.String({ description: "Optional model override" })),
  thinking: Type.Optional(Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, { type: "string", description: "Optional thinking-level override" })),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1, description: "Optional maximum output tokens override" })),
});
const paramsSchema = (profiles: boolean) => Type.Object({
  action: Type.Optional(Type.Enum(["run", "list", "cancel", "closeAgent", "closeWorkflow"] as const, { type: "string", default: "run" })),
  lifecycle: Type.Optional(Type.Enum(["terminal", "workflow"] as const, { type: "string", default: "terminal" })),
  workflowId: Type.Optional(Type.String({ description: "Stable workflow identifier for workflow lifecycle" })),
  agentId: Type.Optional(Type.String({ description: "Stable role identifier for workflow lifecycle" })),
  agent: profiles ? Type.Optional(Type.String({ description: "Exact agent profile name" })) : legacyAgent, task: Type.Optional(Type.String()), cwd: Type.Optional(Type.String({ pattern: "\\S", description: "Required for a single task, including workflow resumes. Child settings and tools are loaded from this directory." })),
  model: Type.Optional(Type.String({ description: "Optional model override for single mode" })),
  thinking: Type.Optional(Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, { type: "string", description: "Optional thinking-level override for single mode" })),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1, description: "Optional maximum output tokens override" })),
  transport: Type.Optional(Type.Enum(TRANSPORTS, { type: "string", description: "Execution transport for all workers in this call; overrides the trusted user default" })),
  readOnly: Type.Optional(Type.Boolean({ description: "Allow only read, grep, find, and ls (or a narrower profile list); disable extension, skill, prompt template, and MCP discovery" })),
  background: Type.Optional(Type.Boolean({ description: "Return immediately and deliver the result later as one follow-up message; works for single, tasks, and chain" })),
  jobId: Type.Optional(Type.String({ description: "Background job id for action cancel" })),
  freshSession: Type.Optional(Type.Boolean({ description: "Start a fresh workflow child context instead of resuming its prior session" })),
  // Set only by a trusted workflow extension from its persisted role configuration.
  workflowMaxTokens: Type.Optional(Type.Integer({ minimum: 1, description: "Internal workflow role output-token limit" })),
  tasks: Type.Optional(Type.Array(taskSchema(profiles), { maxItems: MAX_TASKS })),
  chain: Type.Optional(Type.Array(taskSchema(profiles), { maxItems: MAX_TASKS })),
  agentScope: profiles ? Type.Optional(Type.Enum(["user", "project", "both"] as const, { type: "string", default: "user" })) : Type.Optional(Type.Unknown({ description: "Deprecated: profile mode only" })),
  confirmProjectAgents: profiles ? Type.Optional(Type.Boolean({ default: true })) : Type.Optional(Type.Unknown({ description: "Deprecated: profile mode only" })),
  timeoutMinutes: Type.Optional(Type.Number({ minimum: 1, default: 30 })),
});

const Params = paramsSchema(false);
const GENERAL: AgentConfig = { name: "general", description: "Built-in general-purpose agent", systemPrompt: "", source: "user", filePath: "builtin:general" };
const MIGRATION_ERROR = "Named profiles are disabled. Omit agent and profile-only options for general-purpose delegation, or relaunch with PI_SUBAGENT_PROFILES=1 for managed workflows.";

/** Content-free, best-effort metrics for one dispatch, including background runs.
 * No event is persisted by this extension; listeners must opt into recording.
 */
export function createChildMetrics(emit: (name: string, data: unknown) => void, parentToolCallId?: string, taskIndex = 0) {
  const runId = crypto.randomUUID(), startedAt = Date.now(), started = performance.now();
  const keys = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;
  const totals = Object.fromEntries(keys.map(key => [key, 0]));
  const known = Object.fromEntries(keys.map(key => [key, 0]));
  let turns = 0, finished = false, provider: string | null = null, model: string | null = null, lastStopReason: string | null = null;
  let consistentModel = true, consistentProvider = true;
  const safeLabel = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,256}$/.test(value) ? value : null;
  const safeToolId = (value: unknown) => typeof value === "string" && /^[\x21-\x7e]{1,512}$/.test(value) ? value : null;
  const send = (name: string, data: unknown) => { try { emit(name, data); } catch { /* Never change child outcomes. */ } };
  send("subagents:metrics-start/v1", { runId, parentToolCallId: safeToolId(parentToolCallId), taskIndex });
  return {
    observe(message: any) {
      if (message?.role !== "assistant" || finished) return;
      const nextProvider = safeLabel(message.provider), nextModel = safeLabel(message.model);
      if (turns === 0) { model = nextModel; provider = nextProvider; }
      else { consistentModel &&= model === nextModel; consistentProvider &&= provider === nextProvider; }
      turns++; lastStopReason = message.stopReason;
      for (const key of keys) {
        const value = key === "cost" ? message.usage?.cost?.total : message.usage?.[key];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) { totals[key] += value; known[key]++; }
      }
    },
    finish(state: { status: string; agent: string; modelUsed?: string }, failed = false) {
      if (finished) return;
      finished = true;
      const outcome = failed ? "failed" : lastStopReason === "aborted" ? "aborted" : ["done", "failed", "aborted"].includes(state.status) ? state.status : "failed";
      send("subagents:metrics-end/v1", { runId, parentToolCallId: safeToolId(parentToolCallId), taskIndex, startedAt, endedAt: Date.now(),
        elapsedMs: Math.max(0, performance.now() - started), agent: safeLabel(state.agent), model: consistentModel ? model : null, provider: consistentProvider ? provider : null, outcome, turns,
        usage: Object.fromEntries(keys.map(key => [key, turns > 0 && known[key] === turns ? totals[key] : null])) });
    },
  };
}

function trimOutput(text: string): string {
  if (Buffer.byteLength(text) <= OUTPUT_CAP) return text;
  let value = text.slice(0, OUTPUT_CAP);
  while (Buffer.byteLength(value) > OUTPUT_CAP) value = value.slice(0, -1);
  return `${value}\n\n[Output truncated to 50 KB]`;
}
function finalText(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const text = m.content?.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
    if (text) return text;
  }
  return "";
}
async function withConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i], i); }
  }));
  return out;
}
async function removeOldFailedRuns(): Promise<void> {
  await fs.promises.mkdir(RUN_ROOT, { recursive: true });
  const persistent = new Set((await listWorkflows()).map(w => path.resolve(w.runDir)));
  for (const name of await fs.promises.readdir(RUN_ROOT).catch(() => [] as string[])) {
    const p = path.join(RUN_ROOT, name); if (persistent.has(path.resolve(p))) continue;
    const stat = await fs.promises.stat(p).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > FAILED_RETENTION_MS) await fs.promises.rm(p, { recursive: true, force: true });
  }
}
function piInvocation(args: string[]): { command: string; args: string[] } {
  const script = process.argv[1];
  if (script && !script.startsWith("/$bunfs/root/") && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
  return { command: "pi", args };
}

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const profiles = process.env.PI_SUBAGENT_PROFILES === "1";
  const normalize = (params: Static<typeof Params>): TaskSpec[] => {
    if (!profiles && (["agent", "agentScope", "confirmProjectAgents"].some(key => Object.hasOwn(params, key)) ||
      [...(params.tasks ?? []), ...(params.chain ?? [])].some(item => ["agent", "agentScope", "confirmProjectAgents"].some(key => Object.hasOwn(item, key))))) throw new Error(MIGRATION_ERROR);
    const single = params.task !== undefined ? [{ agent: params.agent, task: params.task, cwd: params.cwd, model: params.model, thinking: params.thinking, maxTokens: params.maxTokens }] : [];
    const modes = Number(single.length > 0) + Number((params.tasks?.length ?? 0) > 0) + Number((params.chain?.length ?? 0) > 0);
    if (modes !== 1) throw new Error("Provide exactly one mode: task, tasks, or chain.");
    const specs = single.length ? single : params.tasks?.length ? params.tasks : params.chain!;
    if (specs.length > MAX_TASKS) throw new Error(`Maximum ${MAX_TASKS} tasks`);
    if (profiles && specs.some(s => !s.agent)) throw new Error("Named profile mode requires an agent name for every task.");
    return specs.map((s, index) => {
      if (typeof s.cwd !== "string" || !s.cwd.trim()) throw new Error(`Task ${index + 1} requires an explicit, non-blank cwd. Child settings and tools are loaded from this directory.`);
      return { ...s, cwd: s.cwd, agent: profiles ? s.agent! : GENERAL.name };
    });
  };
  const active = new Map<string, ActiveTask>();
  const children = new Map<string, () => void>();
  const childExits = new Map<string, Promise<void>>();
  const workflowRuns = new Map<string, Promise<void>>();
  const closingWorkflows = new Set<string>();
  const closingAgents = new Set<string>();
  const closingWorkflowRequests = new Map<string, Promise<string>>();
  const backgroundJobs = new Map<string, { controller: AbortController; agent: string; task: string; startedAt: number; cancelled: boolean }>();
  let backgroundSeq = 0; let shuttingDown = false;
  let widgetCtx: ExtensionContext | undefined;
  const updateWidget = () => {
    if (!widgetCtx?.hasUI) return;
    const rows = [...active.values()].filter(a => a.status === "queued" || a.status === "running");
    if (!rows.length) return widgetCtx.ui.setWidget("subagents", undefined);
    widgetCtx.ui.setWidget("subagents", (_tui, theme) => ({
      invalidate() {},
      render(width: number): string[] {
        const cards: AgentCard[] = rows.slice(0, 8).map(a => ({
          agent: a.agent,
          elapsed: a.startedAt ? `${Math.floor((Date.now() - a.startedAt) / 1000)}s` : "queued",
          model: a.modelUsed ?? a.model ?? "inherited",
          thinking: a.thinkingUsed ?? "inherited",
          currentTool: a.currentTool,
          currentToolElapsed: a.currentToolStartedAt ? `${Math.floor((Date.now() - a.currentToolStartedAt) / 1000)}s` : undefined,
          contextTokens: a.contextTokens,
        }));
        const title = truncateToWidth(theme.fg("muted", `Agents (${rows.length} active)`), Math.max(0, width), "");
        const grid = renderAgentGrid(cards, width, {
          border: text => theme.fg("borderMuted", text),
          title: text => theme.fg("text", theme.bold(text)),
          muted: text => theme.fg("muted", text),
          accent: text => theme.fg("accent", text),
        });
        return width > 0 ? [title, ...grid] : [];
      },
    }));
  };
  pi.on("session_start", async (_e, ctx) => { widgetCtx = ctx; shuttingDown = false; await removeOldFailedRuns(); updateWidget(); });
  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    for (const job of backgroundJobs.values()) { job.cancelled = true; job.controller.abort(); }
    for (const [id, cancel] of children) { const task = active.get(id); if (task) { task.status = "aborted"; task.reason ??= "Parent session shut down"; } cancel(); }
    active.clear(); widgetCtx = undefined;
    await Promise.all(childExits.values());
  });

  // Keep cleanup policy in one action implementation so tools and other extensions cannot diverge.
  const closeWorkflow = (workflowId: string): Promise<string> => {
    const inFlight = closingWorkflowRequests.get(workflowId); if (inFlight) return inFlight;
    const closing = (async () => {
      closingWorkflows.add(workflowId);
      try {
        // A run may be preparing before its first registry write. Mark it closing and await
        // every reserved run before deciding whether workflow metadata exists.
        let workflow = await readWorkflow(workflowId);
        const exits: Promise<void>[] = [];
        const stop = (ownerId: string) => {
          const task = active.get(ownerId);
          if (task) { task.status = "aborted"; task.reason = "Workflow closed"; active.delete(ownerId); }
          children.get(ownerId)?.();
          const exit = childExits.get(ownerId); if (exit) exits.push(exit);
        };
        for (const agent of Object.values(workflow?.agents ?? {})) stop(agent.ownerId);
        for (const ownerId of children.keys()) if (ownerId.startsWith(`${safeId(workflowId)}:`)) stop(ownerId);
        updateWidget();
        exits.push(...[...workflowRuns.entries()].filter(([id]) => id.startsWith(`${safeId(workflowId)}:`)).map(([, run]) => run));
        await Promise.all(exits);
        workflow = await readWorkflow(workflowId);
        if (!workflow) return `Workflow ${workflowId} is already closed`;
        return await mutateWorkflow(workflowId, async () => {
          const current = await readWorkflow(workflowId);
          if (!current) return `Workflow ${workflowId} is already closed`;
          await Promise.all(Object.values(current.agents).map(requireHerdrStopped));
          const failedAgents = Object.values(current.agents).filter(a => a.status === "failed" || a.status === "aborted");
          // Successful child sessions never accompany retained failed diagnostics.
          await Promise.all(Object.values(current.agents).filter(a => a.status === "done").map(a => fs.promises.rm(a.sessionDir, { recursive: true, force: true })));
          if (!failedAgents.length) await fs.promises.rm(current.runDir, { recursive: true, force: true });
          else if (fs.existsSync(current.runDir)) {
            const retained = path.join(RUN_ROOT, `failed-${Date.now()}-${safeId(workflowId)}`);
            await fs.promises.rename(current.runDir, retained);
            // Retention starts at close, not at the original run's timestamp.
            await fs.promises.utimes(retained, new Date(), new Date());
          }
          // Do not remove registry metadata until its session cleanup has succeeded.
          await fs.promises.rm(workflowDir(workflowId), { recursive: true, force: true });
          return `Closed workflow ${workflowId}${failedAgents.length ? "; failed diagnostics retained for 24 hours" : ""}`;
        });
      } finally { closingWorkflows.delete(workflowId); }
    })();
    closingWorkflowRequests.set(workflowId, closing);
    void closing.then(() => closingWorkflowRequests.delete(workflowId), () => closingWorkflowRequests.delete(workflowId));
    return closing;
  };

  const runSubagent = async (params: Static<typeof Params>, signal: AbortSignal | undefined, onUpdate: ((update: any) => void) | undefined, ctx: ExtensionContext, parentToolCallId?: string) => {
      const workflowLifecycle = params.lifecycle === "workflow";
      if (workflowLifecycle && (!params.workflowId || !params.agentId)) throw new Error("workflow lifecycle requires workflowId and agentId");
      if (workflowLifecycle && (params.tasks?.length || params.chain?.length)) throw new Error("workflow lifecycle supports only a single task; send one job at a time");
      const specs = normalize(params);
      const agentDir = getAgentDir();
      const scope: AgentScope = (params.agentScope as AgentScope | undefined) ?? "user";
      const discovery = profiles ? discoverAgents(ctx.cwd, scope) : { agents: [GENERAL], projectAgentsDir: null }; const agents = discovery.agents;
      const requested = specs.map(s => agents.find(a => a.name === s.agent));
      const missing = specs.filter((_, i) => !requested[i]).map(s => s.agent);
      if (missing.length) throw new Error(`Unknown agents: ${missing.join(", ")}. Available: ${agents.map(a => a.name).join(", ") || "none"}`);
      const project = requested.filter((a): a is AgentConfig => a?.source === "project");
      const workflowRunId = workflowLifecycle ? `${safeId(params.workflowId!)}:${safeId(params.agentId!)}` : undefined;
      let releaseWorkflowRun: (() => void) | undefined;
      if (workflowRunId) {
        if (closingWorkflows.has(params.workflowId!) || closingAgents.has(workflowRunId) || workflowRuns.has(workflowRunId)) throw new Error(`Workflow agent ${params.workflowId}/${params.agentId} is already running or closing`);
        let release!: () => void;
        workflowRuns.set(workflowRunId, new Promise<void>(resolve => { release = resolve; }));
        releaseWorkflowRun = () => { workflowRuns.delete(workflowRunId); release(); };
      }
      // These values must remain initialized even when registry/setup work throws;
      // the catch path uses them to settle any pre-existing workflow record.
      let workflowStartedAt: number | undefined;
      let workflowAttemptPersisted = false;
      try {
        const transport = await resolveTransport(params.transport, agentDir);
        if (project.length && (params.confirmProjectAgents ?? true) && ctx.hasUI) {
          const ok = await ctx.ui.confirm("Run project-local agents?", `${project.map(a => a.name).join(", ")}\n${discovery.projectAgentsDir}\n\nThese prompts are repository-controlled.`);
          if (!ok) throw new Error("Project-local agents were not approved");
        }
        const runId = workflowLifecycle ? `workflow-${safeId(params.workflowId!)}` : `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        const runDir = path.join(RUN_ROOT, runId);
        const timeout = (params.timeoutMinutes ?? DEFAULT_TIMEOUT_MS / 60_000) * 60_000;

      const runOne = async (spec: TaskSpec, index: number, prior = ""): Promise<RunResult> => {
        const agent = requested[specs.indexOf(spec)]!;
        const id = workflowLifecycle ? `${safeId(params.workflowId!)}:${safeId(params.agentId!)}` : `${runId}-${index + 1}`;
        const task = prior ? spec.task.replace(/\{previous\}/g, prior) : spec.task;
        const state: ActiveTask = { ...spec, task, id, status: "queued", contextTokens: 0, workflowId: workflowLifecycle ? params.workflowId : undefined, agentId: workflowLifecycle ? params.agentId : undefined };
        const metrics = createChildMetrics((name, data) => pi.events.emit(name, data), parentToolCallId, index);
        const activity = createAgentActivity((name, data) => pi.events.emit(name, data), {
          sessionId: ctx.sessionManager?.getSessionId?.() ?? "", task, agent: agent.name,
          model: spec.model ?? agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
        });
        let activityError: string | undefined;
        let activityTool = "Thinking", activityToolCalls = 0, activityTurns = 0;
        let activityTokens: number | undefined;
        const publishActivity = () => activity.update({ model: state.modelUsed, progress: { label: activityTool },
          stats: { turns: activityTurns, toolCalls: activityToolCalls, tokens: activityTokens } });
        let completedSuccessfully = false;
        try {
        active.set(id, state); updateWidget();
        // Fresh reviewers get a new directory/context. The running-run guard above
        // makes this reset safe: it never deletes a live persisted session.
        const validateIdentity = (prior: WorkflowAgentRecord | undefined) => {
          if (!prior) return;
          if (!profiles && (prior.profile !== agent.name || prior.builtin !== true)) throw new Error("Cannot resume a named-profile workflow as general-purpose. Relaunch with PI_SUBAGENT_PROFILES=1 or use a new workflow identity.");
          if ((profiles && prior.builtin === true) || prior.profile !== agent.name || prior.cwd !== path.resolve(spec.cwd)) throw new Error("A workflow agent cannot change profile or working directory when resumed");
        };
        if (workflowLifecycle) {
          const prior = (await readWorkflow(params.workflowId!))?.agents[params.agentId!];
          await requireHerdrStopped(prior);
          validateIdentity(prior);
        }
        // A Herdr attempt must not overwrite the last saved transcript even if
        // cancellation races its snapshot copy or the registry update fails.
        const sessionDir = workflowLifecycle ? path.join(runDir, `session-${safeId(params.agentId!)}${params.freshSession || transport === "herdr-tab" ? `-${crypto.randomUUID()}` : ""}`) : path.join(runDir, `session-${index + 1}`);
        await fs.promises.mkdir(sessionDir, { recursive: true });
        let workflow: WorkflowRecord | undefined;
        let existing: WorkflowAgentRecord | undefined;
        state.status = "running"; state.startedAt = Date.now(); state.sessionDir = sessionDir; updateWidget();
        if (workflowLifecycle) {
          await mutateWorkflow(params.workflowId!, async () => {
            workflow = await readWorkflow(params.workflowId!);
            existing = workflow?.agents[params.agentId!];
            await requireHerdrStopped(existing);
            validateIdentity(existing);
            workflowStartedAt = state.startedAt;
            const now = new Date().toISOString();
            workflow ??= { workflowId: params.workflowId!, runDir, agents: {}, createdAt: now, updatedAt: now };
            const selectedModel = spec.model ?? agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
            const maxTokens = clampMaxTokens(resolveMaxTokens({ perCall: spec.maxTokens, existing: existing?.maxTokens, profile: agent.maxTokens }), modelMaxTokens(ctx, selectedModel));
            const idleWaitingMs = (existing?.idleWaitingMs ?? 0) + (existing?.lastEndedAt ? Math.max(0, Date.now() - Date.parse(existing.lastEndedAt)) : 0);
            workflow.agents[params.agentId!] = { workflowId: params.workflowId!, agentId: params.agentId!, profile: agent.name, ...(!profiles ? { builtin: true as const } : {}),
              sessionDir: transport === "herdr-tab" && existing?.sessionFile ? path.dirname(existing.sessionFile) : sessionDir,
              sessionFile: params.freshSession && transport === "headless" ? undefined : existing?.sessionFile, status: "running", model: spec.model ?? agent.model, thinking: spec.thinking ?? agent.thinking ?? pi.getThinkingLevel(), maxTokens,
              cwd: path.resolve(spec.cwd), createdAt: existing?.createdAt ?? now, updatedAt: now, ownerId: id, lastTask: task, lastResult: existing?.lastResult,
              activeRunMs: existing?.activeRunMs ?? 0, idleWaitingMs }; 
            await writeWorkflow(workflow);
            await discardHerdrProof(existing?.herdrRecovery);
          });
          workflowAttemptPersisted = true;
        }
        const promptFile = path.join(runDir, `prompt-${index + 1}.md`);
        await fs.promises.writeFile(promptFile, `${agent.systemPrompt}\n\nYou are a child subagent. You cannot delegate to other agents. Report completion, files changed, and unresolved issues.`);
        const args = transport === "headless" ? ["--mode", "json", "-p", "--session-dir", sessionDir] : [];
        let sessionFile: string | undefined;
        if (!params.freshSession && existing?.sessionFile && fs.existsSync(existing.sessionFile)) {
          sessionFile = existing.sessionFile;
          if (transport === "headless") args.push("--session", existing.sessionFile);
        }
        const excluded = transport === "herdr-tab" ? HERDR_DELEGATION_TOOLS.join(",") : "subagent";
        args.push("--name", `subagent:${agent.name}:${id}`, "--extension", CHILD_GUARD, "--exclude-tools", excluded, "--append-system-prompt", promptFile);
        const selectedModel = spec.model ?? agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
        const maxTokens = clampMaxTokens(resolveMaxTokens({ perCall: spec.maxTokens, existing: existing?.maxTokens, profile: agent.maxTokens }), modelMaxTokens(ctx, selectedModel));
        const selectedThinking = spec.thinking ?? agent.thinking ?? pi.getThinkingLevel(); state.modelUsed = selectedModel; state.thinkingUsed = selectedThinking; state.maxTokens = maxTokens;
        publishActivity();
        if (maxTokens !== undefined) args.push("--extension", MAX_TOKENS_OVERRIDE);
        if (selectedModel) args.push("--model", selectedModel);
        args.push("--thinking", selectedThinking);
        const allowed = params.readOnly ? READ_ONLY_TOOLS.filter(tool => !agent.tools?.length || agent.tools.includes(tool)) : agent.tools;
        if (params.readOnly) args.push("--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-approve");
        if (allowed?.length) args.push("--tools", allowed.join(","));
        else if (params.readOnly) args.push("--no-tools");
        if (workflowLifecycle && (closingWorkflows.has(params.workflowId!) || closingAgents.has(id))) throw new Error(`Workflow agent ${params.workflowId}/${params.agentId} is closing`);
        const messages: any[] = []; let stderr = ""; let stopReason = ""; let errorMessage = "";
        let herdrSnapshot: string | undefined;
        let herdrLaunchAttempted: boolean | undefined;
        const usage = { input: 0, output: 0, cost: 0, turns: 0 };
        const observe = (e: any) => {
          if (e.type === "tool_execution_start") { state.currentTool = `${e.toolName} ${JSON.stringify(e.args ?? {}).slice(0, 100)}`; state.currentToolStartedAt = Date.now(); updateWidget(); activityTool = typeof e.toolName === "string" ? e.toolName : "Tool running"; activityToolCalls++; publishActivity(); }
          if (e.type === "tool_execution_end") { state.currentTool = undefined; state.currentToolStartedAt = undefined; updateWidget(); activityTool = "Thinking"; publishActivity(); }
          if (e.type === "message_end" && e.message) {
            messages.push(e.message);
            metrics.observe(e.message);
            if (e.message.role === "assistant") { const u = e.message.usage; usage.turns++; usage.input += u?.input ?? 0; usage.output += u?.output ?? 0; usage.cost += u?.cost?.total ?? 0; state.contextTokens = u?.totalTokens ?? 0; state.modelUsed = e.message.model; stopReason = e.message.stopReason ?? ""; errorMessage = e.message.errorMessage ?? ""; }
            if (e.message.role === "assistant") { activityTurns++; activityTokens = e.message.usage?.totalTokens; publishActivity(); }
            onUpdate?.({ content: [{ type: "text", text: finalText(messages) || `${agent.name} is working...` }], details: { mode: "single", results: [] } }); updateWidget();
          }
        };
        // Keep raw workflow identity separate from the sanitized internal ID. Only
        // this explicit overlay (not process.env) is serialized into Herdr argv.
        const env: Record<string, string> = { PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_ID: id,
          ...(workflowLifecycle ? { PI_WORKFLOW_ID: params.workflowId!, PI_WORKFLOW_ROLE: params.agentId! } : {}) };
        if (maxTokens !== undefined) env.PI_SUBAGENT_MAX_TOKENS = String(maxTokens);
        if (params.readOnly) env.PI_SUBAGENT_READ_ONLY_TOOLS = allowed?.join(",") || "none";
        const controller = new AbortController();
        const abort = () => { state.reason ??= "Aborted by parent"; state.status = "aborted"; controller.abort(); };
        if (signal?.aborted || shuttingDown) abort(); else signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => { state.reason ??= `Timed out after ${Math.round(timeout / 60_000)} minutes`; controller.abort(); }, timeout);
        children.set(id, () => controller.abort());
        const worker = (async () => {
          if (controller.signal.aborted) return 1;
          if (transport === "herdr-tab") {
            const recovery = workflowLifecycle ? {
              root: workflowDir(params.workflowId!),
              reserve: (proof: HerdrRecovery) => mutateWorkflow(params.workflowId!, async () => {
                const current = await readWorkflow(params.workflowId!);
                const agent = current?.agents[params.agentId!];
                if (!current || !agent) throw new Error("Cannot reserve Herdr worker without its workflow record");
                agent.herdrRecovery = proof;
                await writeWorkflow(current);
              }),
            } : undefined;
            const result = await runHerdrWorker({ cwd: spec.cwd, args, task, agentDir, env, signal: controller.signal, onEvent: observe, sessionDir, sessionFile, recovery });
            stderr = result.stderr ?? "";
            herdrSnapshot = result.snapshot;
            herdrLaunchAttempted = result.launchAttempted;
            if (result.cleanupError) state.reason = [state.reason || stderr, result.cleanupError].filter(Boolean).join("; ");
            if (result.aborted) stopReason = "aborted";
            return result.code;
          }
          const invocation = piInvocation([...args, `Task: ${task}`]);
          return new Promise<number>(resolve => {
            const child = spawn(invocation.command, invocation.args, { cwd: spec.cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
            let buffer = "";
            let killTimer: ReturnType<typeof setTimeout> | undefined;
            const kill = () => { child.kill("SIGTERM"); killTimer = setTimeout(() => child.kill("SIGKILL"), 5000); };
            controller.signal.addEventListener("abort", kill, { once: true });
            const line = (raw: string) => {
              if (!raw.trim()) return; let event: any; try { event = JSON.parse(raw); } catch { return; }
              observe(event);
            };
            child.stdout.on("data", d => { buffer += d; const lines = buffer.split("\n"); buffer = lines.pop() ?? ""; lines.forEach(line); });
            child.stderr.on("data", d => stderr += d.toString()); child.on("error", e => { stderr += e.message; });
            child.on("close", code => {
              controller.signal.removeEventListener("abort", kill);
              clearTimeout(killTimer);
              if (buffer.trim()) line(buffer);
              resolve(code ?? 1);
            });
          });
        })();
        childExits.set(id, worker.then(() => {}, () => {}));
        const exitCode = await worker.finally(() => {
          signal?.removeEventListener("abort", abort);
          clearTimeout(timer);
          children.delete(id); childExits.delete(id);
        });
        const output = trimOutput(finalText(messages));
        const aborted = (state.status as Status) === "aborted" || stopReason === "aborted";
        const failed = exitCode !== 0 || stopReason === "error" || aborted || Boolean(state.reason);
        state.status = aborted ? "aborted" : failed ? "failed" : "done"; state.output = output; state.reason ||= errorMessage || (failed ? stderr.trim() || (aborted ? "Child aborted" : `Child exited with code ${exitCode}`) : undefined); state.currentTool = undefined; state.currentToolStartedAt = undefined; updateWidget();
        active.delete(id); updateWidget();
        if (workflowLifecycle) await mutateWorkflow(params.workflowId!, async () => {
          workflow = await readWorkflow(params.workflowId!);
          if (workflow?.agents[params.agentId!]) {
            const record = workflow.agents[params.agentId!];
            if (transport === "headless") {
              const files = (await fs.promises.readdir(sessionDir).catch(() => [] as string[])).filter(f => f.endsWith(".jsonl")).sort();
              if (files.length) record.sessionFile = path.join(sessionDir, files[files.length - 1]);
            } else if (state.status === "done" && herdrSnapshot) {
              record.sessionFile = herdrSnapshot;
              record.sessionDir = sessionDir;
            }
            record.status = state.status; record.updatedAt = new Date().toISOString(); record.lastEndedAt = record.updatedAt;
            record.activeRunMs = (record.activeRunMs ?? 0) + Math.max(0, Date.now() - (state.startedAt ?? Date.now()));
            record.lastResult = output.slice(0, 2000); record.reason = state.reason;
            const proof = record.herdrRecovery;
            const stopped = proof && (herdrLaunchAttempted === false || await herdrStopProved(proof));
            if (stopped) delete record.herdrRecovery;
            await writeWorkflow(workflow);
            if (stopped) await discardHerdrProof(proof);
          }
        });
        completedSuccessfully = true;
        return { ...state, exitCode, usage };
        } catch (error) {
          activityError = error instanceof Error ? error.message : String(error);
          throw error;
        } finally {
          // Final persistence can throw after the subprocess already set status=done.
          metrics.finish(state, !completedSuccessfully);
          const cancelled = state.status === "aborted" || signal?.aborted || shuttingDown || (workflowLifecycle && (closingWorkflows.has(params.workflowId!) || closingAgents.has(id)));
          activity.finish(cancelled ? "cancelled" : completedSuccessfully && state.status === "done" ? "completed" : "failed",
            activityError ?? state.reason ?? state.output ?? "");
          active.delete(id); updateWidget();
        }
      };

      let results: RunResult[] = [];
      if (params.chain?.length) {
        let previous = "";
        for (let i = 0; i < specs.length; i++) { const r = await runOne(specs[i], i, previous); results.push(r); if (r.status !== "done") break; previous = r.output ?? ""; }
      } else if (params.tasks?.length) results = await withConcurrency(specs, MAX_CONCURRENCY, runOne);
      else results = [await runOne(specs[0], 0)];
      const failed = results.filter(r => r.status !== "done");
      if (!workflowLifecycle && !failed.length) await fs.promises.rm(runDir, { recursive: true, force: true });
      const summaries = results.map(r => `### ${r.agent} — ${r.status}\n${r.status === "done" ? r.output || "(no output)" : `Reason: ${r.reason || "unknown failure"}\nSession: ${r.sessionDir}`}`);
        return { content: [{ type: "text" as const, text: `${results.length - failed.length}/${results.length} subagents completed\n\n${summaries.join("\n\n---\n\n")}` }], details: { mode: workflowLifecycle ? "workflow" : params.chain?.length ? "chain" : params.tasks?.length ? "parallel" : "single", results } as Details };
      } catch (error: any) {
        if (workflowLifecycle) await mutateWorkflow(params.workflowId!, async () => {
          const workflow = await readWorkflow(params.workflowId!); const record = workflow?.agents[params.agentId!];
          if (workflow && record) {
            const endedAt = Date.now();
            // If the running record was written, its resume idle interval is already
            // charged. If setup failed first, preserve that interval before closing it.
            if (!settleExceptionalWorkflowTiming(record, workflowStartedAt, endedAt, workflowAttemptPersisted)) return;
            record.status = closingWorkflows.has(params.workflowId!) || closingAgents.has(workflowRunId!) ? "aborted" : "failed";
            record.reason = error.message; record.updatedAt = new Date(endedAt).toISOString(); record.lastEndedAt = record.updatedAt;
            await writeWorkflow(workflow);
          }
        });
        throw error;
      } finally {
        if (workflowRunId) { active.delete(workflowRunId); updateWidget(); }
        releaseWorkflowRun?.();
      }
  };

  // Background jobs run the same code path with their own abort signal, so the
  // tool call returns at once and the result arrives later as a follow-up message.
  const cancelBackground = (jobId: string | undefined): boolean => {
    const job = jobId ? backgroundJobs.get(jobId) : undefined;
    if (!job) return false;
    job.cancelled = true; job.controller.abort(); return true;
  };
  const describeJobs = () => [...backgroundJobs].map(([jobId, j]) => `${jobId}: ${j.agent} running ${Math.floor((Date.now() - j.startedAt) / 1000)}s — ${j.task.slice(0, 80)}`);

  pi.registerCommand("subagents", {
    description: "List background subagents, or cancel one: /subagents cancel [jobId|all]",
    getArgumentCompletions: prefix => {
      const [sub, arg = ""] = prefix.trimStart().split(/\s+/, 2);
      if (!prefix.includes(" ")) return ["list", "cancel"].filter(c => c.startsWith(sub)).map(c => ({ value: c, label: c }));
      if (sub !== "cancel") return null;
      return [...[...backgroundJobs].map(([id, j]) => ({ value: `cancel ${id}`, label: id, description: `${j.agent}: ${j.task.slice(0, 60)}` })),
        ...(backgroundJobs.size > 1 ? [{ value: "cancel all", label: "all", description: "Cancel every background subagent" }] : [])]
        .filter(item => item.label.startsWith(arg));
    },
    handler: async (args, ctx) => {
      const [sub = "list", target] = args.trim().split(/\s+/).filter(Boolean);
      if (sub === "list") return ctx.ui.notify(backgroundJobs.size ? describeJobs().join("\n") : "No background subagents running.", "info");
      if (sub !== "cancel") return ctx.ui.notify("Usage: /subagents [list] | /subagents cancel [jobId|all]", "warning");
      if (!backgroundJobs.size) return ctx.ui.notify("No background subagents running.", "info");
      // With one job running, a bare cancel is unambiguous.
      const ids = target === "all" ? [...backgroundJobs.keys()] : target ? [target] : backgroundJobs.size === 1 ? [...backgroundJobs.keys()] : [];
      if (!ids.length) return ctx.ui.notify(`Several jobs are running; name one or use all:\n${describeJobs().join("\n")}`, "warning");
      const unknown = ids.filter(id => !cancelBackground(id));
      if (unknown.length) return ctx.ui.notify(`Unknown background job: ${unknown.join(", ")}`, "error");
      ctx.ui.notify(`Cancelling ${ids.join(", ")}`, "info");
    },
  });

  const startBackground = (params: Static<typeof Params>, ctx: ExtensionContext, parentToolCallId?: string) => {
    // One job covers the whole call: a parallel batch or chain is cancelled and reported as a unit.
    const specs = normalize(params);
    if (params.lifecycle === "workflow" && (!params.workflowId || !params.agentId || params.tasks?.length || params.chain?.length)) throw new Error("workflow lifecycle requires workflowId, agentId and a single task");
    const agent = params.tasks?.length ? `parallel: ${specs.map(s => s.agent).join(", ")}` : params.chain?.length ? `chain: ${specs.map(s => s.agent).join(" → ")}` : specs[0].agent;
    const jobId = `bg-${++backgroundSeq}`;
    const job = { controller: new AbortController(), agent, task: specs[0].task, startedAt: Date.now(), cancelled: false };
    backgroundJobs.set(jobId, job);
    void runSubagent({ ...params, background: undefined }, job.controller.signal, undefined, ctx, parentToolCallId).then(
      result => result.content.map(c => c.text).join("\n"),
      (error: any) => `Background subagent failed: ${error?.message ?? String(error)}`,
    ).then(text => {
      backgroundJobs.delete(jobId);
      if (shuttingDown) return;
      pi.sendMessage({ customType: "subagent-background-result", display: true, content: `[${jobId}] ${job.agent} ${job.cancelled ? "cancelled" : "finished"}\n\n${text}`, details: { jobId, agent: job.agent } },
        { triggerTurn: !job.cancelled, deliverAs: "followUp" });
    });
    return { content: [{ type: "text" as const, text: `Started background subagent ${jobId} (${agent}). Its result will arrive as a follow-up message; do not wait or poll for it. Cancel with { action: "cancel", jobId: "${jobId}" }.` }],
      details: { mode: "single", results: [], jobId } as Details };
  };

  if (profiles) pi.registerTool({
    name: "list_agent_profiles", label: "Agent profiles",
    description: "List agent profiles currently discoverable by the subagent extension, including their source, description, model, thinking level, and tool restrictions.",
    promptSnippet: "List profiles available to the subagent tool",
    parameters: Type.Object({
      agentScope: Type.Optional(Type.Enum(["user", "project", "both"] as const, { type: "string", default: "user", description: "Which profile locations to include" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const scope: AgentScope = params.agentScope ?? "user";
      const { agents, projectAgentsDir } = discoverAgents(ctx.cwd, scope);
      const text = agents.length
        ? agents.map(agent => [
            `${agent.name} (${agent.source}) — ${agent.description}`,
            `  model: ${agent.model ?? "inherited"}; thinking: ${agent.thinking ?? "inherited"}`,
            `  tools: ${agent.tools?.join(", ") ?? "default"}`,
          ].join("\n")).join("\n")
        : "No agent profiles found.";
      const location = scope === "project" || scope === "both" ? `\nProject agents directory: ${projectAgentsDir ?? "none"}` : "";
      return { content: [{ type: "text", text: `${text}${location}` }], details: undefined };
    },
  });

  pi.registerTool({
    name: "subagent", label: "Subagent",
    description: `${profiles ? "Delegate to an exact named profile; use list_agent_profiles for discovery." : "Delegate a task to the built-in general-purpose agent; no profile is needed."} Default to single mode. Use tasks only when parallel execution is explicitly requested. Child sessions use normal Pi context and compaction rules, are removed on success, and retained for 24 hours on failure. Maximum ${MAX_TASKS} tasks, ${MAX_CONCURRENCY} concurrent, 30 minute default timeout.`,
    promptSnippet: "Delegate isolated tasks to one or more subagents",
    promptGuidelines: [
      profiles ? "Use list_agent_profiles to discover exact profile names for subagent." : "Use subagent with a task alone; it runs the built-in general-purpose agent.",
      "Use subagent in single mode unless the user explicitly requests parallel agents.",
      "Do not delegate trivial work; use subagent for bounded tasks benefiting from isolated context.",
      "Subagents cannot create other subagents. Callers must serialize writing stages in an isolated worktree; parallel same-worktree mutation is unsafe.",
      "Set background: true (any mode) to keep working while the subagent runs; its result arrives later as a follow-up message, so do not poll for it.",
      "Use readOnly: true for a reviewer that must not make changes. Leave transport unset unless overriding the user's configured transport.",
    ],
    parameters: paramsSchema(profiles),
    async execute(_id, params, signal, onUpdate, ctx) {
      widgetCtx = ctx;
      if (!profiles && (["agent", "agentScope", "confirmProjectAgents"].some(key => Object.hasOwn(params, key)) || [...(params.tasks ?? []), ...(params.chain ?? [])].some(item => ["agent", "agentScope", "confirmProjectAgents"].some(key => Object.hasOwn(item, key))))) throw new Error(MIGRATION_ERROR);
      const action = params.action ?? "run";
      if (action === "list") {
        const workflows = await listWorkflows(params.workflowId);
        const workflowText = workflows.length ? workflows.map(w => `${w.workflowId}: ${Object.values(w.agents).map(a => {
          const active = a.activeRunMs ?? 0;
          const idle = (a.idleWaitingMs ?? 0) + (a.status !== "running" && a.lastEndedAt ? Math.max(0, Date.now() - Date.parse(a.lastEndedAt)) : 0);
          return `${a.agentId}=${a.status} (cumulative active run time ${active}ms; persistent idle/waiting time ${idle}ms)`;
        }).join(", ") || "no agents"}`).join("\n") : "No workflow agents.";
        const jobs = describeJobs();
        const text = `${workflowText}\n\n${jobs.length ? `Background jobs:\n${jobs.join("\n")}` : "No background jobs."}`;
        return { content: [{ type: "text", text }], details: { mode: "management", results: [], workflows } as Details };
      }
      if (action === "cancel") {
        if (!cancelBackground(params.jobId)) throw new Error(`Unknown background job: ${params.jobId ?? "(missing jobId)"}`);
        return { content: [{ type: "text", text: `Cancelling ${params.jobId}` }], details: { mode: "management", results: [], jobId: params.jobId } as Details };
      }
      if (action === "closeAgent") {
        if (!params.workflowId || !params.agentId) throw new Error("closeAgent requires workflowId and agentId");
        const ownerId = `${safeId(params.workflowId)}:${safeId(params.agentId)}`;
        if (closingAgents.has(ownerId)) throw new Error(`Workflow agent ${params.workflowId}/${params.agentId} is already closing`);
        closingAgents.add(ownerId);
        try {
          const task = active.get(ownerId);
          if (task) { task.status = "aborted"; task.reason = "Agent closed"; active.delete(ownerId); }
          children.get(ownerId)?.();
          updateWidget();
          const exit = childExits.get(ownerId); const run = workflowRuns.get(ownerId);
          await Promise.all([exit, run].filter((value): value is Promise<void> => Boolean(value)));
          await mutateWorkflow(params.workflowId, async () => {
            const workflow = await readWorkflow(params.workflowId!); const agent = workflow?.agents[params.agentId!];
            if (!workflow || !agent) throw new Error(`Unknown workflow agent: ${params.workflowId}/${params.agentId}`);
            await requireHerdrStopped(agent);
            const failed = agent.status === "failed" || agent.status === "aborted";
            if (!failed) await fs.promises.rm(agent.sessionDir, { recursive: true, force: true });
            else if (fs.existsSync(agent.sessionDir)) {
              const retained = path.join(RUN_ROOT, `failed-${Date.now()}-${safeId(params.workflowId!)}-${safeId(params.agentId!)}`);
              await fs.promises.rename(agent.sessionDir, retained);
              await fs.promises.utimes(retained, new Date(), new Date());
            }
            delete workflow.agents[params.agentId!]; await writeWorkflow(workflow);
            await discardHerdrProof(agent.herdrRecovery);
          });
        } finally { closingAgents.delete(ownerId); }
        return { content: [{ type: "text", text: `Closed ${params.workflowId}/${params.agentId}` }], details: { mode: "management", results: [] } as Details };
      }
      if (action === "closeWorkflow") {
        if (!params.workflowId) throw new Error("closeWorkflow requires workflowId");
        const text = await closeWorkflow(params.workflowId);
        return { content: [{ type: "text", text }], details: { mode: "management", results: [] } as Details };
      }
      if (params.background) return startBackground(params, ctx, _id);
      return runSubagent(params, signal, onUpdate, ctx, _id);
    },
    renderCall(args, theme) { const count = args.tasks?.length ?? args.chain?.length ?? 1; return new Text(theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", count === 1 ? args.agent ?? (profiles ? "single" : "general") : `${count} agents`) + (args.background ? theme.fg("muted", " (background)") : ""), 0, 0); },
    renderResult(result, _options, theme) { const d = result.details as Details | undefined; if (!d) return new Text("subagent", 0, 0); if (d.jobId) return new Text(theme.fg("muted", d.mode === "management" ? `cancelling ${d.jobId}` : `started ${d.jobId} in background`), 0, 0); const ok = d.results.filter(r => r.status === "done").length; return new Text(theme.fg(ok === d.results.length ? "success" : "warning", `${ok}/${d.results.length} completed`) + "\n" + d.results.map(r => `${r.status === "done" ? "✓" : "✗"} ${r.agent}: ${r.reason ?? (r.output || "").split("\n")[0]}`).join("\n"), 0, 0); },
  });
}

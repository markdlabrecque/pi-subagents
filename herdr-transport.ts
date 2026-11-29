import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const BRIDGE = path.join(import.meta.dirname, "herdr-bridge.ts");
const CLI_TIMEOUT = 5_000;
const START_TIMEOUT = 30_000;
const RUN_START_TIMEOUT = 8_000;
const GRACEFUL_STOP_TIMEOUT = 2_000;
const POLL_MS = 100;
const PANE_CHECK_MS = 2_000;
const LOG_CAP = 16 * 1024 * 1024;
const FRAME_CAP = 512 * 1024;

function cli(command: string, args: string[], timeout = CLI_TIMEOUT, api: "Herdr" | "Herdr Core" | "Herdr App" = "Herdr", socket?: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const env = socket ? { ...process.env, HC_SOCKET: socket } : undefined;
    execFile(command, args, { env, timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      let reply: any;
      try { reply = JSON.parse(stdout); } catch { /* Only queries require JSON data. */ }
      const legacy = api === "Herdr";
      if (!error && !reply?.error && (legacy || (reply && typeof reply === "object"))) return resolve(legacy ? reply?.result : reply);
      const detail = (stderr.trim() || stdout.trim() || error?.code || "invalid or missing reply").toString().slice(0, 500);
      reject(new Error(`${api} ${args[0]} failed: ${detail}`));
    });
  });
}

const validId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(id);
const localCoreId = (id: unknown): id is string => typeof id === "string" && /^t[0-9a-z]+$/.test(id);
const ovisId = (id: unknown): id is string => validId(id) && id.startsWith("ovis-");
type CoreTab = { spaceId: string; tabId: string };

function appUnavailable(error: unknown): boolean {
  return error instanceof Error && /^Herdr App ls failed: (?:ENOENT\b|.*no Herdr window.*(?:Connection refused|No such file or directory))/i.test(error.message);
}

async function findAppTab(command: string, terminal: string): Promise<CoreTab | undefined> {
  const layout = await cli(command, ["ls"], CLI_TIMEOUT, "Herdr App");
  if (!Array.isArray(layout.spaces)) throw new Error("invalid Herdr App layout");
  const matches = [];
  for (const space of layout.spaces) {
    if (space?.machine !== null || !validId(space.id) || !Array.isArray(space.tabs)) continue;
    for (const tab of space.tabs) {
      if (!validId(tab?.id) || !Array.isArray(tab.terminals)) continue;
      if (tab.terminals.some((pane: { terminal?: string } | null) => pane?.terminal === terminal)) {
        matches.push({ spaceId: space.id, tabId: tab.id });
      }
    }
  }
  if (matches.length > 1) throw new Error(`terminal ${terminal} matched multiple Herdr App tabs`);
  return matches[0];
}

export function detectHerdr(env: NodeJS.ProcessEnv) {
  const { HC_TERMINAL_ID, HERDR_PANE_ID } = env;
  if (HC_TERMINAL_ID && HERDR_PANE_ID) throw new Error("both HC_TERMINAL_ID and HERDR_PANE_ID are set; unset the stale terminal marker or use headless");
  if (HC_TERMINAL_ID) {
    if (!localCoreId(HC_TERMINAL_ID)) throw new Error("HC_TERMINAL_ID is not a local Herdr Core terminal address");
    return { kind: "core", parent: HC_TERMINAL_ID, command: env.HC_BIN_PATH || "hc" } as const;
  }
  if (validId(HERDR_PANE_ID)) return { kind: "legacy", parent: HERDR_PANE_ID, command: env.HERDR_BIN_PATH || "herdr" } as const;
  throw new Error("no inherited terminal context (HC_TERMINAL_ID or HERDR_PANE_ID)");
}

interface OwnedWorker {
  target: string;
  verify: () => Promise<{ labels?: Record<string, unknown> } | void>;
  prompt: (text: string) => Promise<unknown>;
  escape: () => Promise<unknown>;
  close: () => Promise<unknown>;
}

async function readBridgeExit(dir: string) {
  const raw = await fs.readFile(path.join(dir, "exit.json"), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (raw === undefined) return;
  const record = JSON.parse(raw);
  if (!Number.isSafeInteger(record?.code) || record.code < 0 || typeof record.settled !== "boolean" || typeof record.aborted !== "boolean") throw new Error("invalid Herdr bridge exit record");
  return record as { code: number; settled: boolean; aborted: boolean; sessionFile?: unknown };
}

async function localBoot() {
  const [machine, boot] = await Promise.all(["/etc/machine-id", "/proc/sys/kernel/random/boot_id"].map(file => fs.readFile(file, "utf8").then(text => text.trim(), () => "")));
  if (!/^[a-f0-9]{32}$/.test(machine) || !/^[a-f0-9-]{36}$/.test(boot)) return;
  return { machine: createHash("sha256").update(`pi-subagents:${machine}`).digest("hex"), boot };
}

// Legacy reserves after creating a pane; Core reserves by name before its single-step launch.
type RecoveryIdentity = { backend?: undefined; paneId: string; terminalId: string } | { backend: "core" };
export type HerdrRecovery = RecoveryIdentity & {
  dir: string;
  name: string;
  localBoot?: Awaited<ReturnType<typeof localBoot>>;
};

/** Recovery is observation only. Never retry a close with a persisted pane ID. */
export async function herdrStopProved(recovery: HerdrRecovery): Promise<boolean> {
  if (await readBridgeExit(recovery.dir).catch(() => undefined)) return true;
  if (!recovery.localBoot) return false;
  const now = await localBoot();
  return !!now && now.machine === recovery.localBoot.machine && now.boot !== recovery.localBoot.boot;
}

/** Read only appended bytes; preserve a partial UTF-8 line until its newline arrives. */
function eventReader(file: string, onEvent: (event: any) => void) {
  let offset = 0;
  let pending = Buffer.alloc(0);
  const chunk = Buffer.alloc(64 * 1024);
  return async () => {
    const handle = await fs.open(file, "r").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!handle) return;
    try {
      const size = (await handle.stat()).size;
      if (size < offset || size > LOG_CAP) throw new Error("Herdr bridge event log truncated or exceeded its size limit");
      while (offset < size) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
        if (!bytesRead) break;
        offset += bytesRead;
        const bytes = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
        let start = 0;
        for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
          if (end - start > FRAME_CAP) throw new Error("Herdr bridge event exceeded its size limit");
          onEvent(JSON.parse(bytes.toString("utf8", start, end)));
          start = end + 1;
        }
        pending = bytes.subarray(start);
        if (pending.length > FRAME_CAP) throw new Error("Herdr bridge event exceeded its size limit");
      }
    } finally { await handle.close(); }
    return pending.length;
  };
}

interface Options {
  cwd: string;
  args: string[];
  task: string;
  agentDir: string;
  env: Record<string, string>;
  signal: AbortSignal;
  onEvent: (event: any) => void;
  sessionDir: string;
  sessionFile?: string;
  recovery?: { root: string; reserve: (proof: HerdrRecovery) => Promise<void> };
}

export async function runHerdrWorker(options: Options): Promise<{
  code: number; stderr?: string; aborted?: boolean; cleanupError?: string; snapshot?: string; launchAttempted?: boolean;
}> {
  const { signal } = options;
  let dir: string | undefined;
  let name: string | undefined;
  let owned: OwnedWorker | undefined;
  let core = false;
  let label: "Herdr" | "Herdr Core" = "Herdr";
  let reserved = false;
  let launchAttempted = false;
  let leaveTerminal = false;
  let stage = "checking terminal context";
  let failure: string | undefined;
  let cleanupError: string | undefined;
  try {
    signal.throwIfAborted();
    const { kind, parent, command } = detectHerdr(process.env);
    core = kind === "core";
    if (core) label = "Herdr Core";
    // Terminal addresses are local to a Core instance. hc reads HC_SOCKET;
    // prefer the actual parent terminal's socket over any shell default.
    const socket = core ? process.env.HC_TERMINAL_SOCKET : undefined;
    const call = (args: string[], timeout?: number) => cli(command, args, timeout, label, socket);
    const getCore = (address: string) => call(["get", "--json", address]);
    const getPane = async (id: string) => (await call(["pane", "get", id]))?.pane;
    const app = process.env.HERDR_APP_BIN_PATH || "herdr-app";
    let placement: { frontend: "core"; spaceId: string; workspaceName?: string } | { frontend: "app"; parent: CoreTab } | undefined;
    let workspace: string | undefined;
    if (core) {
      const terminal = await getCore(parent);
      if (terminal?.address !== parent || terminal.state !== "live") throw new Error("no verified live parent terminal");
      const spaceId = terminal.labels?.["herdr.space"];
      if (ovisId(spaceId) && ovisId(terminal.labels?.["herdr.tab"])) {
        placement = { frontend: "core", spaceId };
      } else {
        try {
          const appParent = await findAppTab(app, parent);
          if (!appParent) throw new Error(`parent terminal ${parent} is not in a local Herdr App tab; run Pi from an App or Ovis tab, or choose headless`);
          placement = { frontend: "app", parent: appParent };
        } catch (error) {
          if (!appUnavailable(error)) throw error;
          if (validId(spaceId)) {
            placement = { frontend: "core", spaceId };
          } else {
            // Ovis puts unplaced terminals under Other terminals, which has no
            // assignable space ID. Place the worker without relabeling its parent.
            const where = terminal.labels?.where;
            const name = typeof where === "string" ? where.split(" / ")[0]?.trim() : undefined;
            placement = { frontend: "core", spaceId: `ovis-${randomUUID()}`, workspaceName: `${name || path.basename(path.resolve(options.cwd)) || "Pi"} subagents` };
          }
        }
      }
    } else {
      const pane = await getPane(parent);
      workspace = pane?.workspace_id;
      if (!validId(workspace) || (pane.pane_id !== undefined && pane.pane_id !== parent)) throw new Error("no verified pane workspace");
    }
    signal.throwIfAborted();

    // A PTY close is not a transcript flush. Never give the live worker a path
    // owned by workflow cleanup; publish its snapshot only after confirmed exit.
    dir = await fs.mkdtemp(path.join(options.recovery?.root ?? os.tmpdir(), "pi-subagent-herdr-"));
    await fs.chmod(dir, 0o700);
    const scratchSessionDir = path.join(dir, "session");
    await fs.mkdir(scratchSessionDir, { mode: 0o700 });
    const args = ["--session-dir", scratchSessionDir];
    if (options.sessionFile) {
      const resume = path.join(scratchSessionDir, path.basename(options.sessionFile));
      await fs.copyFile(options.sessionFile, resume);
      args.push("--session", resume);
    }
    args.push(...options.args, "--extension", BRIDGE, "--tui-mode", "regular");
    const workerName = name = `subagent-${randomUUID().replaceAll("-", "").slice(0, 23)}`;
    const env = { ...options.env, PI_CODING_AGENT_DIR: options.agentDir, PI_SUBAGENT_BRIDGE_DIR: dir };
    const envArgs = Object.entries(env).map(([key, value]) => `${key}=${value}`);
    const cwd = path.resolve(options.cwd);
    const reserve = async (identity: RecoveryIdentity) => {
      if (!options.recovery) return;
      stage = "reserving workflow terminal ownership";
      await options.recovery.reserve({ dir: dir!, name: workerName, ...identity, localBoot: await localBoot() });
      reserved = true;
    };

    signal.throwIfAborted();
    // Do not abort CLI mutations mid-flight: cancellation still needs the
    // returned identity to stop only the worker we created.
    let ovisWorkerTab: string | undefined;
    if (placement) {
      await reserve({ backend: "core" });
      signal.throwIfAborted();
      stage = "launching a background terminal";
      launchAttempted = true;
      const spaceId = placement.frontend === "app" ? placement.parent.spaceId : placement.spaceId;
      const labels = ["--label", `herdr.space=${spaceId}`];
      // The App makes a new tab automatically; Ovis groups terminals by Core labels.
      if (placement.frontend === "core") {
        ovisWorkerTab = `ovis-${randomUUID()}`;
        labels.push("--label", `herdr.tab=${ovisWorkerTab}`, "--label", `ovis.tab=${workerName}`);
        if (placement.workspaceName) labels.push("--label", `ovis.workspace=${placement.workspaceName}`);
      }
      const terminal = await call(["run", "--json", "--bg", "--no-notify", "--parent", parent, "--name", workerName,
        ...labels, "--cwd", cwd, "--", "/usr/bin/env", ...envArgs, "pi", ...args], START_TIMEOUT);
      const target = terminal?.address;
      if (!localCoreId(target) || target === parent || terminal.name !== workerName) throw new Error("no verified terminal address returned");
      owned = {
        target,
        async verify() {
          const current = await getCore(target);
          if (current?.address !== target || current.name !== workerName || current.parent !== parent || current.state !== "live") {
            throw new Error("owned terminal is no longer live or its identity changed");
          }
          return current;
        },
        prompt: text => call(["send", "--json", target, text]),
        escape: () => call(["keys", "--json", target, "esc"]),
        async close() {
          const killed = await call(["kill", "--json", target]);
          if (killed?.address !== target || killed.name !== workerName || killed.state !== "finished") throw new Error("Herdr Core did not acknowledge the terminal stop");
          return killed;
        },
      };
    } else {
      const tabArgs = ["tab", "create", "--workspace", workspace!, "--cwd", cwd, "--label", workerName, "--no-focus"];
      for (const value of envArgs) tabArgs.push("--env", value);
      stage = "creating an unfocused tab";
      const pane = (await call(tabArgs))?.root_pane;
      if (!validId(pane?.pane_id) || !validId(pane.terminal_id) || pane.pane_id === parent || pane.workspace_id !== workspace) throw new Error("no verified root pane identity returned");
      const target = pane.pane_id;
      const terminalId = pane.terminal_id;
      owned = {
        target,
        async verify() {
          const current = await getPane(target);
          if (current?.pane_id !== target || current.terminal_id !== terminalId) throw new Error("owned pane vanished or its terminal identity changed");
        },
        prompt: text => call(["agent", "prompt", workerName, text]),
        escape: () => call(["pane", "send-keys", target, "esc"]),
        close: () => call(["pane", "close", target]),
      };
      await reserve({ paneId: target, terminalId });
      signal.throwIfAborted();
      stage = "starting interactive Pi";
      launchAttempted = true;
      await call(["agent", "start", workerName, "--kind", "pi", "--pane", target, "--timeout", String(START_TIMEOUT), "--", ...args], START_TIMEOUT + CLI_TIMEOUT);
    }
    signal.throwIfAborted();
    const readExit = () => readBridgeExit(dir!);
    stage = "checking bridge readiness";
    const readyDeadline = performance.now() + (core ? START_TIMEOUT : CLI_TIMEOUT);
    while (true) {
      signal.throwIfAborted();
      if (await readExit()) throw new Error("interactive Pi exited before task submission");
      const ready = await fs.stat(path.join(dir, "ready")).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (ready?.isFile()) break;
      if (performance.now() >= readyDeadline) throw new Error("interactive Pi did not load the child bridge");
      await delay(POLL_MS, undefined, { signal });
    }
    if (placement?.frontend === "core") {
      stage = "checking Ovis tab placement";
      const current = await owned.verify();
      const labels = current && current.labels;
      if (!labels || labels["herdr.space"] !== placement.spaceId || labels["herdr.tab"] !== ovisWorkerTab) {
        throw new Error(`Core did not place ${owned.target} in a separate Ovis tab in the expected workspace`);
      }
    } else if (placement) {
      const appParent = placement.parent;
      stage = "checking Herdr App tab placement";
      const deadline = performance.now() + CLI_TIMEOUT;
      // Wait for the App's asynchronous layout update before submitting a task
      // that might complete (and exit) before the App sees the live terminal.
      while (true) {
        signal.throwIfAborted();
        if (await readExit()) throw new Error("interactive Pi exited before task submission");
        const tab = await findAppTab(app, owned.target);
        if (tab?.spaceId === appParent.spaceId && tab.tabId !== appParent.tabId) break;
        if (tab || performance.now() >= deadline) throw new Error(`Herdr App did not place ${owned.target} in a separate tab in the parent space`);
        await delay(POLL_MS, undefined, { signal });
      }
      await owned.verify();
    }
    stage = "submitting the task";
    signal.throwIfAborted();
    await owned.prompt(`Task: ${options.task}`);
    stage = "waiting for Pi to start the submitted task";
    let started = false;
    let stopReason: string | undefined;
    const drain = eventReader(path.join(dir, "events.jsonl"), event => {
      if (event.type === "agent_start") { started = true; stage = "waiting for the bridge outcome"; }
      else {
        if (event.type === "message_end" && event.message?.role === "assistant") stopReason = event.message.stopReason;
        options.onEvent(event);
      }
    });
    const startDeadline = performance.now() + RUN_START_TIMEOUT;
    let nextPaneCheck = performance.now() + PANE_CHECK_MS;
    while (true) {
      signal.throwIfAborted();
      const outcome = await readExit();
      const partial = await drain();
      if (outcome) {
        if (!started) throw new Error(`Pi exited before starting the submitted task (exit ${outcome.code}); check model authentication or startup prompts`);
        if (partial) throw new Error("Herdr bridge exited with a partial event");
        if (!outcome.settled) throw new Error("interactive Pi exited without a settled outcome");
        leaveTerminal = true;
        let snapshot: string | undefined;
        signal.throwIfAborted();
        if (outcome.code === 0 && !outcome.aborted && stopReason !== "error" && stopReason !== "aborted" && outcome.sessionFile !== undefined) {
          const file = outcome.sessionFile;
          if (typeof file !== "string" || path.basename(file) !== file || !file.endsWith(".jsonl")) throw new Error("invalid Herdr bridge snapshot filename");
          const target = path.join(options.sessionDir, file);
          const temp = `${target}.${workerName}.tmp`;
          try {
            await fs.copyFile(path.join(scratchSessionDir, file), temp);
            signal.throwIfAborted();
            await fs.rename(temp, target);
            snapshot = target;
          } finally { await fs.rm(temp, { force: true }); }
        }
        return { code: outcome.code, aborted: outcome.aborted, snapshot, launchAttempted };
      }
      if (!started && performance.now() >= startDeadline) throw new Error(`Pi did not acknowledge agent_start within ${RUN_START_TIMEOUT / 1000}s after Herdr accepted the prompt; check model authentication or startup prompts`);
      if (started && performance.now() >= nextPaneCheck) {
        // A just-exited child might have written the outcome during the query.
        try {
          await owned.verify();
        } catch (error) {
          if (await readExit()) continue;
          throw error;
        }
        nextPaneCheck = performance.now() + PANE_CHECK_MS;
      }
      await delay(POLL_MS, undefined, { signal });
    }
  } catch (error) {
    failure = `${label} ${stage === "checking terminal context" ? "unavailable: " : ""}${stage}: ${error instanceof Error ? error.message : String(error)}`;
    if (stage === "creating an unfocused tab" && !owned) failure += "; no verified pane identity received (no Pi worker started)";
    if (stage === "launching a background terminal" && !owned) cleanupError = `${label} stop unconfirmed for ${name}: launch did not return a verified address`;
  } finally {
    if (owned && !leaveTerminal) {
      const identity = owned;
      const target = `${core ? "terminal" : "pane"} ${identity.target} (${name})`;
      const exitProved = () => readBridgeExit(dir!).then(Boolean, () => false);
      let stoppedGracefully = signal.aborted && await exitProved();
      if (launchAttempted && !stoppedGracefully && !await exitProved()) {
        try {
          await identity.verify();
          // Escape asks a busy Pi to abort; agent_settled then requests shutdown.
          await identity.escape();
          const deadline = performance.now() + GRACEFUL_STOP_TIMEOUT;
          while (!(stoppedGracefully = await exitProved()) && performance.now() < deadline) await delay(POLL_MS);
        } catch { /* Reverify before attempting a forced close. */ }
        if (!stoppedGracefully) stoppedGracefully = await exitProved();
      }
      if (!stoppedGracefully) {
        try {
          // Core keeps the finished terminal's history; a verified Pi exit needs no kill.
          if (!core || !await exitProved()) {
            await identity.verify();
            const closed = await identity.close();
            if (!closed || typeof closed !== "object") throw new Error(`${label} did not acknowledge the pane close`);
            if (launchAttempted && !await exitProved()) {
              cleanupError = `${label} stop unconfirmed for ${target}: close acknowledgement is not worker exit proof`;
            }
          }
        } catch (error) {
          if (!core || !await exitProved()) cleanupError = `${label} could not close owned ${target}: ${String(error)}`;
        }
      }
    }
    if (dir && !reserved) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return { code: 1, stderr: failure, cleanupError, launchAttempted };
}

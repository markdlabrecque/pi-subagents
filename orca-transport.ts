import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { KILL_GRACE_MS } from "./worker-stop.mjs";
import type { WorkerInvocation, WorkerOutput } from "./herdr-transport.ts";

import { createLaunchPermit, revokeLaunchPermit, LAUNCH_PROTOCOL } from "./orca-launch.mjs";

export interface OrcaRecovery { dir: string; name: string; launchProtocol?: number; localBoot?: { machine: string; boot: string }; }

async function localBoot(): Promise<OrcaRecovery["localBoot"]> {
  const [machine, boot] = await Promise.all(["/etc/machine-id", "/proc/sys/kernel/random/boot_id"].map(file =>
    readFile(file, "utf8").then(text => text.trim(), () => "")));
  return /^[a-f0-9]{32}$/.test(machine) && /^[a-f0-9-]{36}$/.test(boot)
    ? { machine: createHash("sha256").update(`pi-subagents:${machine}`).digest("hex"), boot } : undefined;
}

export async function orcaWorkerStopped(proof: OrcaRecovery): Promise<boolean> {
  if (await access(join(proof.dir, "stopped")).then(() => true, () => false)) return true;
  if (proof.launchProtocol === LAUNCH_PROTOCOL && revokeLaunchPermit(proof.dir)) return true;
  const current = proof.localBoot && await localBoot();
  return Boolean(current && current.machine === proof.localBoot!.machine && current.boot !== proof.localBoot!.boot);
}
export type OrcaCLI = (args: string[]) => Promise<any>;
const STOP_MS = KILL_GRACE_MS + 2_000;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Resolve once. A broken selected executable must never fall through to another build. */
export function orcaExecutable(env: NodeJS.ProcessEnv, platform = process.platform): string {
  return env.ORCA_CLI_COMMAND || (env.ORCA_DEV_REPO_ROOT ? "orca-dev" : platform === "linux" ? "orca-ide" : "orca");
}
export function orcaCLI(env: NodeJS.ProcessEnv, cwd: string): OrcaCLI {
  const command = orcaExecutable(env);
  return args => new Promise((resolve, reject) => {
    execFile(command, [...args, "--json"], { env, cwd, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`${command}: ${error.message}${stderr ? `: ${stderr.trim()}` : ""}`));
      try {
        const reply = JSON.parse(stdout);
        if (!reply.ok) throw new Error(reply.error?.message ?? "Orca refused the request");
        resolve(reply);
      } catch (cause) { reject(cause); }
    });
  });
}

/** Capture only the handle in the allocation receipt, never a replacement found by title/list. */
export function ownedOrcaTerminal(reply: any, runtimeId: string, worktreeId: string) {
  const terminal = reply?.result?.terminal;
  if (reply?._meta?.runtimeId !== runtimeId || terminal?.worktreeId !== worktreeId ||
      typeof terminal?.handle !== "string" || !terminal.handle.startsWith("term_") ||
      terminal.executionHostId !== "local") throw new Error("Orca returned an invalid or foreign worker terminal receipt");
  return { handle: terminal.handle as string };
}

export class OrcaDispatch {
  private runtimeId?: string;
  private worktreeId?: string;
  private selector?: string;
  private owned?: { handle: string };
  private dir?: string;
  private pendingTermination = false;
  private allocationAttempted = false;
  private runAttempted = false;
  get terminationUnconfirmed() { return this.pendingTermination; }
  constructor(private readonly cli: OrcaCLI) {}

  /** Read-only preflight. Only failures here may fall back to headless. */
  async prepare(): Promise<void> {
    const reply = await this.cli(["worktree", "current"]);
    const worktree = reply?.result?.worktree;
    if (!reply?._meta?.runtimeId || worktree?.hostId !== "local" || !worktree?.id || !worktree.identity?.key)
      throw new Error("Orca requires an unambiguous local caller workspace and runtime identity");
    this.runtimeId = reply._meta.runtimeId;
    this.worktreeId = worktree.id;
    this.selector = `identity:${worktree.identity.key}`;
  }

  async run(invocation: WorkerInvocation, signal: AbortSignal, output: WorkerOutput,
    persist: (proof: OrcaRecovery) => Promise<void> = async () => {}): Promise<number> {
    if (this.runAttempted) throw new Error("An Orca dispatch is one-shot");
    this.runAttempted = true;
    if (signal.aborted) return 1;
    if (!this.selector) throw new Error("Orca preflight was not completed");
    this.dir = await mkdtemp(join(tmpdir(), "pi-orca-"));
    const channel = join(this.dir, "lease.sock"), stoppedPath = join(this.dir, "stopped");
    const server = createServer();
    let peer: Socket | undefined, hello: any, started = false, finished = false;
    let outcome: { code: number; error?: string } | undefined;
    let events = "", offset = 0;
    const start = () => {
      if (!hello || !this.owned || started || finished || signal.aborted) return;
      if (hello.handle !== this.owned.handle) throw new Error("Orca runner connected from an unexpected terminal");
      started = true; this.pendingTermination = true;
      const env = Object.fromEntries(Object.entries(invocation.env).filter(([key]) => !key.startsWith("ORCA_")));
      peer!.write(JSON.stringify({ type: "start", ...invocation, env, stoppedPath }) + "\n");
    };
    let channelError: string | undefined;
    server.on("connection", socket => {
      if (peer || finished) { socket.destroy(); return; }
      peer = socket;
      socket.on("error", () => {});
      socket.on("close", () => { if (!outcome) channelError = "Orca worker lease lost before exit status"; });
      createInterface({ input: socket, crlfDelay: Infinity }).on("line", line => {
        try {
          const frame = JSON.parse(line);
          if (frame.type === "hello" && !hello) { hello = frame; start(); }
          else if (started && frame.type === "exit" && Number.isInteger(frame.code) && frame.code >= 0) {
            outcome = frame;
            this.pendingTermination = false; // Runner emits this only after observed child close.
          }
          else throw new Error("Unexpected Orca runner frame");
        } catch (error) { channelError = String(error); socket.destroy(); }
      });
    });
    const drain = async () => {
      const text = await readFile(join(this.dir!, "events.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      if (text.length < offset || text.length > 50 * 1024 * 1024) throw new Error("Invalid or oversized Orca event stream");
      const lines = (events + text.slice(offset)).split("\n"); events = lines.pop()!; offset = text.length;
      for (const line of lines) { JSON.parse(line); output.stdout(`${line}\n`); }
    };
    let listening = false;
    let stopDeadline: number | undefined;
    try {
      server.listen(channel); await once(server, "listening"); listening = true;
      // Create authorization BEFORE publishing recovery proof, even before allocation.
      createLaunchPermit(this.dir);
      this.pendingTermination = true;
      await persist({ dir: this.dir, name: "Orca interactive worker", launchProtocol: LAUNCH_PROTOCOL, localBoot: await localBoot() });
      if (signal.aborted) return 1;
      this.allocationAttempted = true;
      const command = [process.versions.bun ? "node" : process.execPath, join(import.meta.dirname, "orca-worker.mjs"), channel].map(quote).join(" ");
      const reply = await this.cli(["terminal", "create", "--worktree", this.selector, "--title", "Pi subagent", "--command", command]);
      this.owned = ownedOrcaTerminal(reply, this.runtimeId!, this.worktreeId!);
      start();
      const startupDeadline = performance.now() + 10_000;
      while (!outcome) {
        if (signal.aborted) {
          if (!started) return 1;
          if (!stopDeadline) { peer?.write('{"type":"stop"}\n'); stopDeadline = performance.now() + STOP_MS; }
          if (performance.now() >= stopDeadline) throw new Error("Orca worker termination unconfirmed");
        }
        if (channelError) throw new Error(channelError);
        if (!started && performance.now() >= startupDeadline) throw new Error("Orca worker did not connect");
        await drain(); await delay(50);
      }
      await drain();
      // A runner exit is necessary but not sufficient: only Pi's bridge can attest settlement.
      const exit = await readFile(join(this.dir, "exit.json"), "utf8").then(JSON.parse).catch(() => undefined);
      if (outcome.error) output.stderr(`${outcome.error}\n`);
      const settled = exit?.code === 0 && exit.settled === true && exit.aborted === false && !events;
      if (outcome.code === 0 && !outcome.error && !settled) output.stderr("Orca Pi did not record successful structured settlement\n");
      return outcome.code === 0 && !outcome.error && settled ? 0 : 1;
    } finally {
      finished = true; peer?.destroy();
      if (listening) await new Promise<void>(resolve => server.close(() => resolve()));
      // Race the runner for authorization; sending start is not proof it claimed it.
      // Only revocation (or observed exit) can authorize a stopped marker.
      if (revokeLaunchPermit(this.dir)) this.pendingTermination = false;
      if (this.pendingTermination) {
        const deadline = stopDeadline ?? performance.now() + STOP_MS;
        do {
          if (await access(stoppedPath).then(() => true, () => false)) { this.pendingTermination = false; break; }
          await delay(50);
        } while (performance.now() < deadline);
      }
    }
  }

  async cleanup(preserveProof = false): Promise<string | undefined> {
    const warnings: string[] = [];
    if (this.owned) {
      try {
        // A runtime change invalidates the receipt. Never relist to recover a new handle.
        const current = await this.cli(["worktree", "current"]);
        if (current?._meta?.runtimeId !== this.runtimeId) throw new Error("runtime changed; original terminal handle was not closed");
        // Orca handles are runtime-scoped: close atomically refuses an old handle
        // with terminal_handle_stale, including a runtime change after preflight.
        // Never relist/retry against a replacement terminal.
        const reply = await this.cli(["terminal", "close", "--terminal", this.owned.handle]);
        if (reply?._meta?.runtimeId !== this.runtimeId || reply?.result?.close?.handle !== this.owned.handle || reply.result.close.ptyKilled !== true)
          throw new Error("terminal stop was not acknowledged");
      } catch (error) { warnings.push(`Orca terminal cleanup (${this.owned.handle}): ${String(error)}`); }
    } else if (this.allocationAttempted) warnings.push("Orca allocation receipt unavailable; no terminal IDs were guessed or closed");
    if (this.dir && !this.pendingTermination && !preserveProof) await rm(this.dir, { recursive: true, force: true }).catch(error => warnings.push(`Orca bridge cleanup: ${String(error)}`));
    return warnings.join("; ") || undefined;
  }
}

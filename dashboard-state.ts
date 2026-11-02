import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";

export type JobStatus = "running" | "done" | "failed" | "aborted";
export interface DashboardJob {
  id: string; jobId: string; owner: string; pid: number; session: string;
  agent: string; task: string; cwd: string; startedAt: number; updatedAt: number;
  endedAt?: number; status: JobStatus; detail?: string;
}
export interface DashboardState { version: 1; jobs: DashboardJob[]; }
export const dashboardHint = "Dashboard: herdr plugin pane open --plugin markdlabrecque.pi-subagents --entrypoint subagents --focus";
export const defaultStateDir = () => process.env.PI_SUBAGENTS_STATE_DIR
  ?? path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"), "subagents");
const validId = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error.code !== "ESRCH"; }
}
export async function readDashboardState(dir = defaultStateDir()): Promise<DashboardState> {
  try {
    const state = JSON.parse(await fs.readFile(path.join(dir, "state.json"), "utf8"));
    if (state.version !== 1 || !Array.isArray(state.jobs)) throw new Error("Unsupported dashboard state");
    return state;
  } catch (error: any) {
    if (error.code === "ENOENT") return { version: 1, jobs: [] };
    throw error;
  }
}

/** All writers merge under one cross-process lock; a session only updates its own rows. */
export class DashboardStore {
  readonly owner = randomUUID();
  private pending: Promise<unknown> = Promise.resolve();
  readonly dir: string;
  constructor(dir = defaultStateDir()) { this.dir = dir; }
  private mutate(change: (state: DashboardState) => void): Promise<void> {
    const next = this.pending.catch(() => {}).then(async () => {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const lock = path.join(this.dir, "state.lock");
      let handle: fs.FileHandle | undefined;
      for (let i = 0; i < 200; i++) {
        try { handle = await fs.open(lock, "wx", 0o600); break; }
        catch (error: any) {
          if (error.code !== "EEXIST") throw error;
          // A crashed writer may leave the lock behind. Never steal a live writer's lock.
          const info = await fs.stat(lock).catch(() => undefined);
          if (info && Date.now() - info.mtimeMs > 30_000) {
            const pid = Number(await fs.readFile(lock, "utf8").catch(() => "0"));
            if (!Number.isSafeInteger(pid) || pid <= 0 || !processAlive(pid)) await fs.unlink(lock).catch(() => {});
          }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      if (!handle) throw new Error("Dashboard state is busy");
      const temp = path.join(this.dir, `state.${this.owner}.tmp`);
      try {
        await handle.writeFile(String(process.pid));
        const state = await readDashboardState(this.dir);
        change(state);
        // Ended rows are useful history, but do not retain task text forever.
        state.jobs = state.jobs.filter(job => !job.endedAt || Date.now() - job.endedAt < 86_400_000);
        await fs.writeFile(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
        await fs.rename(temp, path.join(this.dir, "state.json"));
      } finally {
        await fs.rm(temp, { force: true });
        await handle.close();
        await fs.unlink(lock);
      }
    });
    this.pending = next;
    return next;
  }
  async start(input: Pick<DashboardJob, "jobId" | "session" | "agent" | "task" | "cwd" | "startedAt">): Promise<string> {
    const id = `${this.owner}-${input.jobId}`;
    if (!validId(id)) throw new Error("Invalid dashboard job ID");
    await this.mutate(state => state.jobs.push({ ...input, id, owner: this.owner, pid: process.pid, status: "running", updatedAt: Date.now() }));
    return id;
  }
  async finish(id: string, status: Exclude<JobStatus, "running">, detail: string): Promise<void> {
    await this.mutate(state => {
      const job = state.jobs.find(job => job.id === id && job.owner === this.owner);
      if (job) Object.assign(job, { status, detail: detail.slice(0, 2000), endedAt: Date.now(), updatedAt: Date.now() });
    });
  }
}

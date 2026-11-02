#!/usr/bin/env -S node --experimental-strip-types
import { pathToFileURL } from "node:url";
import { readDashboardState, processAlive, type DashboardJob } from "./dashboard-state.ts";

// Treat task/model output as plain text, never terminal escape sequences.
const plain = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
export function renderDashboard(jobs: DashboardJob[], width = 80, now = Date.now()): string[] {
  const lines = ["PI SUBAGENTS", "Background jobs · all pi sessions", ""];
  if (!jobs.length) lines.push("No background jobs yet.");
  for (const job of [...jobs].sort((a, b) => b.startedAt - a.startedAt)) {
    const stale = job.status === "running" && !processAlive(job.pid);
    const status = stale ? "stale" : job.status;
    const elapsed = Math.max(0, Math.floor(((job.endedAt ?? (stale ? job.updatedAt : now)) - job.startedAt) / 1000));
    lines.push(`${job.jobId}  ${job.agent}  [${status}]  ${elapsed}s`, `Task: ${job.task}`, `Session: ${job.session} · PID ${job.pid}`, `Cwd: ${job.cwd}`);
    if (job.detail) lines.push(`Result: ${job.detail}`);
    if (stale) lines.push("Owner exited. This job cannot be cancelled.");
    lines.push("");
  }
  return lines.flatMap(line => {
    const text = Array.from(plain(line)); const out: string[] = [];
    const columns = Math.max(1, Math.floor(width));
    do { out.push(text.splice(0, columns).join("")); } while (text.length);
    return out;
  });
}
export async function main() {
  const once = process.argv.includes("--once") || !process.stdout.isTTY;
  const draw = async () => {
    try {
      const { jobs } = await readDashboardState();
      const text = renderDashboard(jobs, process.stdout.columns ?? 80).join("\n");
      process.stdout.write((once ? "" : "\x1b[H\x1b[2J") + text + "\n");
    } catch (error: any) { process.stderr.write(`Dashboard: ${error.message}\n`); if (once) process.exitCode = 1; }
  };
  await draw();
  if (!once) {
    const timer = setInterval(() => { void draw(); }, 1000);
    const close = () => { clearInterval(timer); process.exit(); };
    process.once("SIGTERM", close); process.once("SIGINT", close);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

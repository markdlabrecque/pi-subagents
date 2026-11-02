#!/usr/bin/env -S node --experimental-strip-types
import { pathToFileURL } from "node:url";
import { emitKeypressEvents } from "node:readline";
import { readDashboardState, requestCancel, jobIsStale, type DashboardJob } from "./dashboard-state.ts";

// Treat task/model output as plain text, never terminal escape sequences.
const plain = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
export function renderDashboard(jobs: DashboardJob[], width = 80, now = Date.now(), selectedId?: string): string[] {
  const running = jobs.filter(job => job.status === "running" && !jobIsStale(job, now)).length;
  const lines = ["PI SUBAGENTS", `${running} running · ${jobs.length - running} ended / stale`, ""];
  if (!jobs.length) lines.push("No background jobs yet.");
  for (const job of [...jobs].sort((a, b) => b.startedAt - a.startedAt)) {
    const stale = jobIsStale(job, now);
    const status = stale ? "stale" : job.status;
    const elapsed = Math.max(0, Math.floor(((job.endedAt ?? (stale ? job.updatedAt : now)) - job.startedAt) / 1000));
    lines.push(`${job.id === selectedId ? ">" : " "} ${job.jobId}  ${job.agent}  [${status}]  ${elapsed}s`, `Task: ${job.task}`, `Session: ${job.session} · PID ${job.pid}`, `Cwd: ${job.cwd}`);
    if (job.detail) lines.push(`Result: ${job.detail}`);
    if (stale) lines.push("Owner exited or heartbeat lost. Cannot cancel.");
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
  if (process.argv.includes("--cancel")) {
    const id = process.argv[process.argv.indexOf("--cancel") + 1];
    try { await requestCancel(id ?? ""); console.log(`Cancellation requested: ${id}`); }
    catch (error: any) { console.error(error.message); process.exitCode = 1; }
    return;
  }
  const once = process.argv.includes("--once") || !process.stdout.isTTY;
  let jobs: DashboardJob[] = [], selected = 0, scroll = 0, confirmId: string | undefined, notice = "", drawing = false;
  const draw = async () => {
    if (drawing) return;
    drawing = true;
    try {
      jobs = (await readDashboardState()).jobs.sort((a, b) => b.startedAt - a.startedAt);
      selected = Math.max(0, Math.min(selected, jobs.length - 1));
      const width = process.stdout.columns ?? 80;
      const lines = renderDashboard(jobs, width, Date.now(), jobs[selected]?.id);
      if (once) { console.log(lines.join("\n")); return; }
      const height = Math.max(4, (process.stdout.rows ?? 24) - 3);
      const selectedLine = lines.findIndex(line => line.startsWith("> "));
      if (selectedLine >= 0 && selectedLine < scroll) scroll = selectedLine;
      if (selectedLine >= scroll + height) scroll = selectedLine - height + 1;
      scroll = Math.max(0, Math.min(scroll, Math.max(0, lines.length - height)));
      const body = lines.slice(scroll, scroll + height).map((line, i) => {
        if (line.startsWith("> ")) return `\x1b[1;36m${line}\x1b[0m`;
        if (scroll + i === 0) return `\x1b[1;36m${line}\x1b[0m`;
        return line;
      });
      while (body.length < height) body.push("");
      const footer = confirmId ? "Cancel selected job? y / n" : "j/k select · c cancel · q quit";
      body.push("─".repeat(width), footer.slice(0, width), plain(notice).slice(0, width));
      process.stdout.write("\x1b[H\x1b[2J" + body.join("\r\n"));
    } catch (error: any) {
      if (once) { console.error(`Dashboard: ${error.message}`); process.exitCode = 1; }
      else { notice = error.message; process.stdout.write(`\x1b[H\x1b[2JDashboard: ${plain(notice)}\r\nq quit`); }
    } finally { drawing = false; }
  };
  if (once) { await draw(); return; }
  process.stdout.write("\x1b[?1049h\x1b[?25l");
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode?.(true); process.stdin.resume();
  const timer = setInterval(() => { void draw(); }, 1000);
  const close = () => {
    clearInterval(timer); process.stdin.setRawMode?.(false);
    process.stdout.write("\x1b[?25h\x1b[?1049l"); process.exit();
  };
  process.once("SIGTERM", close); process.once("SIGINT", close);
  process.stdout.on("resize", () => { void draw(); });
  process.stdin.on("keypress", async (_text, key) => {
    if (key.name === "q" || (key.ctrl && key.name === "c")) return close();
    if (confirmId) {
      if (key.name === "y") {
        try { await requestCancel(confirmId); notice = "Cancellation requested. Waiting for parent."; }
        catch (error: any) { notice = error.message; }
      }
      confirmId = undefined;
    } else if (key.name === "j" || key.name === "down") { selected++; notice = ""; }
    else if (key.name === "k" || key.name === "up") { selected--; notice = ""; }
    else if (key.name === "pagedown") scroll += 10;
    else if (key.name === "pageup") scroll -= 10;
    else if (key.name === "c" && jobs[selected]) {
      const job = jobs[selected];
      if (job.status !== "running" || jobIsStale(job)) notice = "Only live running jobs can be cancelled.";
      else confirmId = job.id;
    }
    await draw();
  });
  await draw();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

// Trusted one-shot TUI runner. The private socket is a lease, never a prompt channel.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { workerStop } from "./worker-stop.mjs";
import { claimLaunchPermit, revokeLaunchPermit } from "./orca-launch.mjs";

const socket = createConnection(process.argv[2]);
const reader = createInterface({ input: socket, crlfDelay: Infinity });
function stopped() {
  try { writeFileSync(join(dirname(process.argv[2]), "stopped"), "", { flag: "wx", mode: 0o600 }); } catch { /* fail closed */ }
}
let child, termination, stopping = false, ended = false;
const startup = setTimeout(() => socket.destroy(), 10_000);
function stop() {
  if (ended || stopping) return;
  stopping = true;
  if (child) termination.request();
  else { revokeLaunchPermit(dirname(process.argv[2])); clearTimeout(startup); socket.destroy(); }
}
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) process.on(signal, stop);
socket.on("error", () => {});
socket.on("close", stop);
socket.on("connect", () => socket.write(JSON.stringify({ type: "hello", handle: process.env.ORCA_TERMINAL_HANDLE }) + "\n"));
reader.on("line", line => {
  let frame;
  try { frame = JSON.parse(line); } catch { stop(); return; }
  if (frame.type === "stop") { stop(); return; }
  if (frame.type !== "start" || child || stopping) { stop(); return; }
  clearTimeout(startup);
  // Recovery may have revoked authorization after the parent sent this frame.
  // Only the winner of this atomic rename may spawn, never an absent permit.
  if (!claimLaunchPermit(dirname(process.argv[2]))) { stop(); return; }
  // Keep this terminal's Orca identity, not the parent's structured-chat identity.
  const env = { ...frame.env, ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("ORCA_"))) };
  let error;
  try { child = spawn(frame.command, frame.args, { cwd: frame.cwd, env, stdio: "inherit" }); }
  catch (cause) {
    stopped();
    ended = true;
    socket.end(JSON.stringify({ type: "exit", code: 1, error: cause.message }) + "\n");
    return;
  }
  termination = workerStop(child);
  child.on("error", cause => { error = cause.message; if (!child.pid) stopped(); });
  child.once("exit", () => {
    termination.clear();
    // Proof is written only after an observed child exit (not signal delivery).
    stopped();
  });
  child.once("close", (code, signal) => {
    ended = true; termination.clear();
    if (!socket.destroyed) socket.end(JSON.stringify({ type: "exit", code: code ?? 1,
      error: error ?? (stopping || signal ? "Orca worker interrupted" : undefined) }) + "\n");
  });
});

#!/usr/bin/env node
// Minimal external boundary double. No live Orca or model provider is contacted.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const file = process.env.ORCA_TEST_LOG;
appendFileSync(file, JSON.stringify(args) + "\n");
const scenario = process.env.ORCA_TEST_CASE;
const statePath = file + ".state";
const state = (() => { try { return JSON.parse(readFileSync(statePath, "utf8")); } catch { return { next: 0, pids: {} }; } })();
const reply = result => console.log(JSON.stringify({ ok: true, result, _meta: { runtimeId: scenario === "changed-runtime" && state.next && args[0] === "worktree" ? "replacement" : "runtime" } }));
if (args[0] === "worktree") {
  if (scenario === "unavailable") { console.error("selected Orca unavailable"); process.exit(1); }
  reply({ worktree: { id: "work", hostId: "local", identity: { key: "caller" } } });
} else if (args[1] === "create") {
  const handle = `term_${++state.next}`;
  const command = args[args.indexOf("--command") + 1];
  const child = spawn("sh", ["-c", command], { env: { ...process.env, ORCA_TERMINAL_HANDLE: handle }, stdio: "ignore", detached: true });
  child.unref(); state.pids[handle] = child.pid;
  writeFileSync(statePath, JSON.stringify(state));
  if (scenario === "lost-receipt") { console.error("allocation response lost"); process.exit(1); }
  reply({ terminal: { handle, incarnationId: handle + "-incarnation", executionHostId: "local", worktreeId: "work" } });
} else if (args[1] === "close") {
  const handle = args[args.indexOf("--terminal") + 1];
  if (!Object.hasOwn(state.pids, handle)) throw Error("refuse unowned terminal");
  if (scenario === "stale-handle") {
    console.error("terminal_handle_stale: runtime changed during close"); process.exit(1);
  }
  try { process.kill(state.pids[handle], "SIGHUP"); } catch {}
  reply({ close: { handle, ptyKilled: true } });
} else throw Error("unexpected command");

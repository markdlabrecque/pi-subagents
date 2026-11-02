import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DashboardStore, readDashboardState, requestCancel, jobIsStale } from "../dashboard-state.ts";
import { renderDashboard } from "../dashboard.ts";

const root = path.resolve(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(os.tmpdir(), "pi-dashboard-test-"));
test.after(() => rm(dir, { recursive: true, force: true }));
const piRoot = path.join(os.homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent");
const require = createRequire(path.join(piRoot, "package.json"));
const jiti = require("jiti")(import.meta.url, { moduleCache: false, alias: {
  "@earendil-works/pi-coding-agent": path.join(piRoot, "dist/index.js"),
  "@earendil-works/pi-ai": path.join(piRoot, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
  "@earendil-works/pi-tui": path.join(piRoot, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  typebox: require.resolve("typebox"),
} });
process.env.PI_SUBAGENTS_STATE_DIR = path.join(dir, "state");
process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
const extension = (await jiti.import(path.join(root, "index.ts"))).default;
const input = { jobId: "bg-1", agent: "reviewer", task: "Check lifecycle", cwd: dir, session: "test-session", startedAt: Date.now() };

test("concurrent session writers preserve each other's jobs and cannot finish foreign rows", async () => {
  const target = path.join(dir, "shared");
  const a = new DashboardStore(target), b = new DashboardStore(target);
  const [idA, idB] = await Promise.all([a.start(input), b.start(input)]);
  assert.notEqual(idA, idB);
  await a.finish(idB, "aborted", "wrong owner");
  await a.finish(idA, "done", "review complete");
  const { jobs } = await readDashboardState(target);
  assert.equal(jobs.length, 2);
  assert.equal(jobs.find(j => j.id === idA).status, "done");
  assert.equal(jobs.find(j => j.id === idB).status, "running");
});

test("a spawned background child persists then renders running and ended state", async t => {
  const cwd = path.join(dir, "project");
  await mkdir(path.join(cwd, ".pi/agents"), { recursive: true });
  await writeFile(path.join(cwd, ".pi/agents/reviewer.md"), "---\nname: reviewer\ndescription: fixture\n---\nReview.\n");
  const script = path.join(cwd, "child.cjs");
  await writeFile(script, `setTimeout(() => console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'background child complete'}],stopReason:'stop'}})), 300);`);
  const prior = process.argv[1]; process.argv[1] = script;
  t.after(() => { process.argv[1] = prior; });
  const tools = new Map(), messages = [], hooks = new Map();
  extension({ on(n, fn) { hooks.set(n, fn); }, events: { on() {} }, registerCommand() {}, registerTool(t) { tools.set(t.name, t); }, getThinkingLevel() { return "off"; }, sendMessage(m) { messages.push(m); } });
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "qa-session" }, modelRegistry: { find() {} } };
  const result = await tools.get("subagent").execute("test", { agent: "reviewer", task: "Real background child fixture", background: true, agentScope: "project", confirmProjectAgents: false }, undefined, undefined, ctx);
  assert.equal(result.details.jobId, "bg-1");
  assert.match(result.content[0].text, /Dashboard: herdr plugin pane open --plugin markdlabrecque.pi-subagents --entrypoint subagents --focus/);
  let state = await readDashboardState(process.env.PI_SUBAGENTS_STATE_DIR);
  assert.equal(state.jobs[0].status, "running");
  assert.match(renderDashboard(state.jobs).join("\n"), /reviewer.*running/);
  for (let i = 0; i < 100 && !messages.length; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(messages.length, 1);
  assert.match(messages[0].content, /Dashboard: herdr plugin pane open/);
  state = await readDashboardState(process.env.PI_SUBAGENTS_STATE_DIR);
  assert.equal(state.jobs[0].status, "done");
  assert.match(renderDashboard(state.jobs).join("\n"), /background child complete/);
  const once = spawnSync(process.execPath, [path.join(root, "dashboard.ts"), "--once"], { encoding: "utf8" });
  assert.equal(once.status, 0, once.stderr);
  assert.match(once.stdout, /qa-session/);
});

test("dashboard file cancellation aborts a live child and shutdown settles only its own session", async t => {
  const cwd = path.join(dir, "cancel-project");
  await mkdir(path.join(cwd, ".pi/agents"), { recursive: true });
  await writeFile(path.join(cwd, ".pi/agents/reviewer.md"), "---\nname: reviewer\ndescription: fixture\n---\nReview.\n");
  const script = path.join(cwd, "child.cjs");
  await writeFile(script, "setInterval(() => {}, 1000);");
  const prior = process.argv[1]; process.argv[1] = script;
  t.after(() => { process.argv[1] = prior; });
  function runtime(session) {
    const tools = new Map(), messages = [], hooks = new Map();
    extension({ on(n, fn) { hooks.set(n, fn); }, events: { on() {} }, registerCommand() {}, registerTool(t) { tools.set(t.name, t); }, getThinkingLevel() { return "off"; }, sendMessage(m, options) { messages.push({ m, options }); } });
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => session }, modelRegistry: { find() {} } };
    return { messages, hooks, start: () => tools.get("subagent").execute("test", { agent: "reviewer", task: "Wait for cancellation", background: true, agentScope: "project", confirmProjectAgents: false }, undefined, undefined, ctx) };
  }
  const a = runtime("cancel-a"), b = runtime("cancel-b");
  t.after(async () => { await a.hooks.get("session_shutdown")(); await b.hooks.get("session_shutdown")(); });
  await Promise.all([a.start(), b.start()]);
  let state = await readDashboardState(process.env.PI_SUBAGENTS_STATE_DIR);
  const rowA = state.jobs.find(j => j.session === "cancel-a"), rowB = state.jobs.find(j => j.session === "cancel-b");
  assert.notEqual(rowA.id, rowB.id);
  await requestCancel(rowA.id, process.env.PI_SUBAGENTS_STATE_DIR);
  for (let i = 0; i < 150 && !a.messages.length; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(a.messages.length, 1);
  assert.equal(a.messages[0].options.triggerTurn, false);
  assert.match(a.messages[0].m.content, /cancelled/);
  state = await readDashboardState(process.env.PI_SUBAGENTS_STATE_DIR);
  assert.equal(state.jobs.find(j => j.id === rowA.id).status, "aborted");
  assert.equal(state.jobs.find(j => j.id === rowB.id).status, "running");
  await b.hooks.get("session_shutdown")();
  state = await readDashboardState(process.env.PI_SUBAGENTS_STATE_DIR);
  assert.equal(state.jobs.find(j => j.id === rowB.id).status, "aborted");
  assert.equal(b.messages.length, 0, "shutdown never posts a follow-up into another session");
});

test("narrow rendering wraps task text and strips terminal controls", () => {
  const job = { ...input, id: "abc", owner: "owner", pid: process.pid, status: "done", updatedAt: 2000, endedAt: 3000, startedAt: 1000, task: "hello\x1b[2J world" };
  const lines = renderDashboard([job], 32, 99999);
  assert.ok(lines.every(line => Array.from(line).length <= 32));
  assert.doesNotMatch(lines.join("\n"), /\x1b/);
  assert.match(lines.join("\n"), /2s/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
const repo = path.resolve(import.meta.dirname, "..");
const piRoot = path.join(homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent");
const require = createRequire(path.join(piRoot, "package.json"));
const jiti = require("jiti")(import.meta.url, { moduleCache: false, alias: {
  "@earendil-works/pi-coding-agent": path.join(piRoot, "dist/index.js"),
  "@earendil-works/pi-ai": path.join(piRoot, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
  "@earendil-works/pi-tui": path.join(piRoot, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  typebox: require.resolve("typebox"),
} });
const runtimeDir = await mkdtemp(path.join(tmpdir(), "pi-card-test-runtime-"));
const inheritedAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = runtimeDir;
const subagents = (await jiti.import(path.join(repo, "index.ts"))).default;
if (inheritedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = inheritedAgentDir;
test.after(() => rm(runtimeDir, { recursive: true, force: true }));

test("actual package publishes failed background setup outcome with no active controls", async () => {
  const hooks = new Map(), tools = new Map(), emitted = [], entries = [], messages = [];
  subagents({ events: { on() { return () => {}; }, emit(_name, card) { emitted.push(card); } },
    on(name, handler) { hooks.set(name, handler); }, registerTool(t) { tools.set(t.name, t); }, registerCommand() {},
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data: structuredClone(data) }); }, sendMessage(m) { messages.push(m); },
  });
  const ctx = { cwd: tmpdir(), hasUI: false, sessionManager: { getSessionFile: () => "/tmp/failed-setup-session", getBranch: () => entries, getEntries: () => entries }, ui: { notify() {} } };
  await hooks.get("session_start")({}, ctx);
  const result = await tools.get("subagent").execute("test", { agent: "definitely-missing-card-profile", task: "bad setup", background: true, agentScope: "project" }, undefined, undefined, ctx);
  assert.equal(result.details.jobId, "bg-1"); assert.equal(emitted[0].fields.find(f => f.label === "State").value, "running");
  for (let i = 0; !messages.length && i < 100; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(messages.length, 1); assert.equal(emitted.at(-1).fields.find(f => f.label === "State").value, "failed");
  assert.deepEqual(emitted.at(-1).actions, []); assert.match(emitted.at(-1).fields.find(f => f.label === "Result").value, /Unknown agents/);
  await hooks.get("session_shutdown")();
});

test("actual package command cancellation and tree switch retire controls without leaking late output", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-card-lifecycle-"));
  const oldArgv = process.argv[1];
  try {
    await mkdir(path.join(dir, ".pi/agents"), { recursive: true });
    await writeFile(path.join(dir, ".pi/agents/worker.md"), "---\nname: worker\ndescription: local child\n---\nFixture\n");
    const child = path.join(dir, "child.cjs"); await writeFile(child, "setInterval(() => {}, 1000);"); process.argv[1] = child;
    const hooks = new Map(), tools = new Map(), commands = new Map(), emitted = [], entries = [], messages = [];
    let branch = entries;
    subagents({ events: { on() { return () => {}; }, emit(_name, card) { emitted.push(card); } },
      on(name, handler) { hooks.set(name, handler); }, registerTool(t) { tools.set(t.name, t); }, registerCommand(n, c) { commands.set(n, c); },
      appendEntry(customType, data) { entries.push({ type: "custom", customType, data: structuredClone(data) }); }, sendMessage(m) { messages.push(m); }, getThinkingLevel: () => "off",
    });
    const ctx = { cwd: dir, hasUI: false, modelRegistry: { find() {} }, ui: { notify() {} }, sessionManager: { getSessionFile: () => path.join(dir, "session"), getBranch: () => branch, getEntries: () => entries } };
    await hooks.get("session_start")({}, ctx);
    const tool = tools.get("subagent");
    await tool.execute("run", { agent: "worker", task: "wait", background: true, agentScope: "project" }, undefined, undefined, ctx);
    // Allow the asynchronous setup to actually spawn its child before cancellation.
    await new Promise(r => setTimeout(r, 150));
    await commands.get("subagents").handler("cancel bg-1", ctx);
    assert.equal(emitted.at(-1).fields.find(f => f.label === "State").value, "cancelling");
    for (let i = 0; !messages.length && i < 100; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(emitted.at(-1).fields.find(f => f.label === "State").value, "aborted");
    await tool.execute("run2", { agent: "worker", task: "old branch task", background: true, agentScope: "project" }, undefined, undefined, ctx);
    await new Promise(r => setTimeout(r, 150));
    branch = []; const before = emitted.length; const messagesBefore = messages.length;
    await hooks.get("session_tree")({}, ctx);
    assert.ok(emitted.slice(before).every(c => c.title === "Background card unavailable"));
    await new Promise(r => setTimeout(r, 150));
    assert.equal(messages.length, messagesBefore, "old branch completion cannot enter the new branch");
    assert.deepEqual(emitted.at(-1).actions, []);
    await hooks.get("session_shutdown")();
  } finally { process.argv[1] = oldArgv; await rm(dir, { recursive: true, force: true }); }
});

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { readDashboardState, requestCancel } from "../dashboard-state.ts";
import { renderDashboard } from "../dashboard.ts";

const repo = path.resolve(import.meta.dirname, "..");
const piRoot = path.join(homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent");
const require = createRequire(path.join(piRoot, "package.json"));
const jiti = require("jiti")(import.meta.url, { moduleCache: false, alias: {
  "@earendil-works/pi-coding-agent": path.join(piRoot, "dist/index.js"),
  "@earendil-works/pi-ai": path.join(piRoot, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
  "@earendil-works/pi-tui": path.join(piRoot, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  typebox: require.resolve("typebox"),
} });
const runtime = await mkdtemp(path.join(tmpdir(), "pi-dashboard-card-integration-"));
const savedEnv = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_SUBAGENTS_STATE_DIR: process.env.PI_SUBAGENTS_STATE_DIR };
process.env.PI_CODING_AGENT_DIR = runtime;
process.env.PI_SUBAGENTS_STATE_DIR = path.join(runtime, "dashboard");
const subagents = (await jiti.import(path.join(repo, "index.ts"))).default;
for (const [key, value] of Object.entries(savedEnv)) {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}
test.after(() => rm(runtime, { recursive: true, force: true }));

async function until(check, label) {
  const end = Date.now() + 10_000;
  while (!await check()) {
    assert.ok(Date.now() < end, `Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const stateOf = card => card.fields.find(field => field.label === "State").value;

for (const route of ["card", "dashboard"]) {
  test(`same background job is visible in both outputs and ${route} cancellation settles both`, async () => {
    const dir = await mkdtemp(path.join(runtime, `${route}-`));
    const savedArgv = process.argv[1];
    const hooks = new Map(), tools = new Map(), listeners = new Map();
    const cards = [], entries = [], messages = [];
    try {
      await mkdir(path.join(dir, ".pi/agents"), { recursive: true });
      await writeFile(path.join(dir, ".pi/agents/worker.md"), "---\nname: worker\ndescription: deterministic local child\n---\nFixture\n");
      const ready = path.join(dir, "ready");
      const stopped = path.join(dir, "stopped");
      const child = path.join(dir, "child.cjs");
      await writeFile(child, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid)); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(stopped)}, 'SIGTERM'); process.exit(143); }); setInterval(() => {}, 1000);`);
      process.argv[1] = child;
      subagents({
        events: { on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name); }, emit(name, card) { assert.equal(name, "herdr-web-ui:card"); cards.push(card); } },
        on(name, handler) { hooks.set(name, handler); }, registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {},
        appendEntry(customType, data) { entries.push({ type: "custom", customType, data: structuredClone(data) }); },
        sendMessage(message, options) { messages.push({ message, options }); }, getThinkingLevel: () => "off",
      });
      const sessionFile = path.join(dir, "session");
      const ctx = { cwd: dir, hasUI: false, ui: { notify() {} }, modelRegistry: { find() {} }, sessionManager: {
        getSessionFile: () => sessionFile, getSessionId: () => route, getBranch: () => entries, getEntries: () => entries,
      } };
      await hooks.get("session_start")({}, ctx);
      const result = await tools.get("subagent").execute("run", { agent: "worker", task: `Shared ${route} cancellation`, background: true, agentScope: "project" }, undefined, undefined, ctx);
      await until(() => readFile(ready).then(() => true, () => false), "actual child startup");
      const running = cards.at(-1);
      assert.equal(running.title, `Background job ${result.details.jobId}`);
      assert.equal(stateOf(running), "running");
      const row = (await readDashboardState(path.join(runtime, "dashboard"))).jobs.find(job => job.session === route);
      assert.equal(row.jobId, result.details.jobId);
      assert.equal(row.status, "running");
      assert.equal(row.task, running.fields.find(field => field.label === "Task").value);
      assert.match(renderDashboard([row]).join("\n"), /running/);
      if (route === "card") {
        listeners.get("herdr-web-ui:card:action")({ version: 1, cardId: running.id, actionId: "cancel", revision: "bridge-validated-fixture", pid: process.pid, sessionFile });
        assert.equal(stateOf(cards.at(-1)), "cancelling");
      } else {
        await requestCancel(row.id, path.join(runtime, "dashboard"));
      }
      await until(() => messages.length === 1, "terminal result in both outputs");
      assert.equal(await readFile(stopped, "utf8"), "SIGTERM");
      assert.equal(cards.at(-1).id, running.id);
      assert.equal(stateOf(cards.at(-1)), "aborted");
      assert.deepEqual(cards.at(-1).actions, []);
      const terminal = (await readDashboardState(path.join(runtime, "dashboard"))).jobs.find(job => job.id === row.id);
      assert.equal(terminal.status, "aborted");
      assert.ok(terminal.endedAt >= terminal.startedAt);
      assert.match(renderDashboard([terminal]).join("\n"), /aborted/);
      assert.equal(messages[0].options.triggerTurn, false);
      assert.match(messages[0].message.content, /Dashboard: herdr plugin pane open/);
      await assert.rejects(requestCancel(row.id, path.join(runtime, "dashboard")), /no longer running/);
    } finally {
      await hooks.get("session_shutdown")?.();
      process.argv[1] = savedArgv;
    }
  });
}

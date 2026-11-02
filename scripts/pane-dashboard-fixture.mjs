// Local Pi API and child-process fixtures. No provider calls or credentials.
import { createRequire } from "node:module";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
const root = path.resolve(import.meta.dirname, "..");
const temp = process.env.PI_SUBAGENTS_FIXTURE_DIR;
if (!temp || !process.env.PI_SUBAGENTS_STATE_DIR || !process.env.PI_CODING_AGENT_DIR) throw new Error("Fixture requires isolated state and agent directories");
const piRoot = process.env.PI_TEST_RUNTIME ?? path.join(homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent");
const require = createRequire(path.join(piRoot, "package.json"));
const jiti = require("jiti")(import.meta.url, { moduleCache: false, alias: {
  "@earendil-works/pi-coding-agent": path.join(piRoot, "dist/index.js"),
  "@earendil-works/pi-ai": path.join(piRoot, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
  "@earendil-works/pi-tui": path.join(piRoot, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  typebox: require.resolve("typebox"),
} });
await mkdir(path.join(temp, ".pi/agents"), { recursive: true });
for (const agent of ["implementor", "reviewer"]) await writeFile(path.join(temp, ".pi/agents", `${agent}.md`), `---\nname: ${agent}\ndescription: local dashboard fixture\n---\nFixture only.\n`);
const child = path.join(temp, "child.cjs");
await writeFile(child, `if (process.argv.at(-1).includes('Review')) setTimeout(() => console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Local child fixture complete. No model invoked.'}],stopReason:'stop'}})), 100); else setInterval(() => {}, 1000);`);
process.argv[1] = child;
const tools = new Map(), hooks = new Map(), messages = [];
(await jiti.import(path.join(root, "index.ts"))).default({
  on(name, fn) { hooks.set(name, fn); }, events: { on() {} }, registerCommand() {}, registerTool(t) { tools.set(t.name, t); },
  getThinkingLevel: () => "off", sendMessage(m) { messages.push(m); },
});
const ctx = { cwd: temp, hasUI: false, sessionManager: { getSessionId: () => "pane-dashboard-qa" }, modelRegistry: { find() {} } };
for (const [agent, task] of [["reviewer", "Review background job lifecycle and cancellation"], ["implementor", "Persist job state and build the Herdr pane dashboard"]]) {
  await tools.get("subagent").execute("fixture", { agent, task, agentScope: "project", confirmProjectAgents: false, background: true }, undefined, undefined, ctx);
}
while (!messages.length) await new Promise(r => setTimeout(r, 20));
await writeFile(path.join(temp, "ready"), "Two actual background child fixtures dispatched; no model invoked.\n");
const keepAlive = setInterval(() => {}, 1000);
process.once("SIGTERM", async () => {
  await hooks.get("session_shutdown")(); clearInterval(keepAlive);
  // Retained diagnostics belong to this fixture and can be removed with its temp root.
  const state = JSON.parse(await readFile(path.join(process.env.PI_SUBAGENTS_STATE_DIR, "state.json"), "utf8"));
  const { rm } = await import("node:fs/promises");
  for (const job of state.jobs) for (const line of (job.detail ?? "").split("\n")) {
    if (line.startsWith("Session: /tmp/pi-subagents/")) await rm(path.dirname(line.slice(9)), { recursive: true, force: true });
  }
  process.exit(0);
});

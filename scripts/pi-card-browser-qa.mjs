// Bun harness: real Pi TUI + B1 bridge + B2 emitter in a real isolated Herdr pane.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const repo = resolve(import.meta.dirname, "..");
const ovis = process.env.OVIS_QA_DIR;
const piRoot = process.env.PI_TEST_RUNTIME || "/home/mark/.local/lib/node_modules/@earendil-works/pi-coding-agent";
assert.ok(ovis && resolve(ovis).startsWith(resolve(tmpdir()) + "/") && !existsSync(join(ovis, ".git")) && existsSync(join(ovis, "dist/index.html")), "OVIS_QA_DIR must be a disposable, built B1 archive under /tmp");
const root = mkdtempSync(join(tmpdir(), "pi-card-b2-"));
const evidence = join(repo, "evidence/pi-card"); mkdirSync(evidence, { recursive: true });
for (const name of Object.keys(process.env)) if (/^(HERDR|OMO|SENPI|PI)_/.test(name)) delete process.env[name];
Object.assign(process.env, { HERDR_ENV: "1", HERDR_TEST_SESSION: `pi-card-b2-${process.pid}`, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), OVIS_STATE_DIR: join(root, "ovis"), PI_CODING_AGENT_DIR: join(root, "agent"), PI_CARD_QA_ROOT: root });
const load = p => import(pathToFileURL(join(ovis, p)).href);
const commands = [], errors = [];
function herdr(args) {
  const full = ["herdr", "--session", process.env.HERDR_TEST_SESSION, ...args];
  const r = Bun.spawnSync(full, { env: process.env, stdout: "pipe", stderr: "pipe" });
  const entry = { command: full, exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }; commands.push(entry);
  assert.equal(r.exitCode, 0, JSON.stringify(entry));
  try { return r.stdout.length ? JSON.parse(r.stdout.toString()) : null; } catch { return r.stdout.toString(); }
}
async function until(check, label, timeout = 20000) {
  for (const end = Date.now() + timeout; !await check();) { if (Date.now() > end) throw new Error(`Timed out: ${label}`); await Bun.sleep(100); }
}
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const jsonl = p => existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
let browser, server, paneId, page;
try {
  process.chdir(ovis);
  await load("scripts/test-herdr.ts");
  const { workspaceCreate } = await load("server/herdr/client.ts");
  const workspace = await workspaceCreate({ cwd: root, label: "B2 real Pi card QA" });
  paneId = workspace.root_pane.pane_id;
  const agent = process.env.PI_CODING_AGENT_DIR;
  mkdirSync(join(agent, "agents"), { recursive: true }); mkdirSync(join(agent, "sessions/qa"), { recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-6.1-sol", defaultThinkingLevel: "off", enableSkillCommands: false }));
  writeFileSync(join(agent, "agents/fixture.md"), "---\nname: fixture\ndescription: deterministic local child, no provider\nmodel: openai/gpt-6.1-sol\n---\nQA only.\n");
  const sessionFile = join(agent, "sessions/qa/2026-11-02T00-00-00-000Z_874f092a-951a-4a49-9329-f5ec4042c353.jsonl");
  const timestamp = Date.now();
  writeFileSync(sessionFile, [
    { type: "session", version: 3, id: "874f092a-951a-4a49-9329-f5ec4042c353", timestamp: new Date(timestamp).toISOString(), cwd: root },
    { type: "message", id: "qa-user", parentId: null, timestamp: new Date(timestamp).toISOString(), message: { role: "user", content: "Validate actual background job cards with deterministic local children.", timestamp } },
    { type: "message", id: "qa-assistant", parentId: "qa-user", timestamp: new Date(timestamp).toISOString(), message: { role: "assistant", api: "openai-responses", provider: "openai", model: "gpt-6.1-sol", stopReason: "stop", timestamp, content: [{ type: "text", text: "Local QA fixture. No model invoked. Jobs below use the real Pi subagent lifecycle and child processes." }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
  ].map(v => JSON.stringify(v)).join("\n") + "\n");
  const herdrIntegration = join(root, "herdr-agent-state.ts");
  writeFileSync(herdrIntegration, readFileSync(process.env.HERDR_PI_INTEGRATION || "/home/mark/.pi/agent/extensions/herdr-agent-state.ts"));
  const bridge = join(root, "bridge.js");
  const build = await Bun.build({ entrypoints: [join(ovis, "integrations/pi-ask.ts")], target: "node", format: "esm" }); assert.equal(build.success, true, String(build.logs));
  await Bun.write(bridge, build.outputs[0]);
  // The parent is the installed Pi CLI. Its normal piInvocation launches this named wrapper
  // for children. Only PI_SUBAGENT_CHILD processes take the deterministic fixture branch.
  const wrapper = join(root, "pi.mjs");
  writeFileSync(wrapper, `import {appendFileSync,existsSync} from 'node:fs';
if(process.env.PI_SUBAGENT_CHILD==='1') {
 process.title='local-fixture-child';
 const root=process.env.PI_CARD_QA_ROOT;
 const log=(event)=>appendFileSync(root+'/children.jsonl',JSON.stringify({event,pid:process.pid,parent:process.ppid,task:process.argv.at(-1)})+'\\n');
 log('started'); process.on('SIGTERM',()=>{log('SIGTERM');process.exit(143)});
 const timer=setInterval(()=>{if(process.argv.at(-1).includes('Complete local')&&existsSync(root+'/release')) {clearInterval(timer);log('completed');console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Deterministic local child completed. No provider invoked.'}],stopReason:'stop'}}));}},50);
} else { await import(${JSON.stringify(pathToFileURL(join(piRoot, "dist/bundle/cli.js")).href)}); }
`);
  const launchEnv = { PI_CODING_AGENT_DIR: agent, PI_CARD_QA_ROOT: root, HERDR_TEST_SESSION: process.env.HERDR_TEST_SESSION, HERDR_SOCKET: process.env.HERDR_SOCKET, HERDR_SOCKET_PATH: process.env.HERDR_SOCKET, HERDR_ENV: "1" };
  const command = `env -u PI_SUBAGENT_CHILD ${Object.entries(launchEnv).map(([k,v]) => `${k}=${quote(v)}`).join(" ")} ${quote(Bun.which("node"))} ${quote(wrapper)} --no-extensions --no-skills --no-prompt-templates -e ${quote(herdrIntegration)} -e ${quote(bridge)} -e ${quote(join(repo, "scripts/pi-card-fixture.ts"))} --session ${quote(sessionFile)}`;
  herdr(["pane", "run", paneId, command]);
  await until(() => existsSync(join(root, "ready.json")), "real Pi loaded bridge and B2");
  const ready = JSON.parse(readFileSync(join(root, "ready.json"), "utf8"));
  const { createServer } = await load("server/index.ts");
  const { chromium } = await load("node_modules/playwright-core/index.mjs");
  const { chromePath } = await load("scripts/chrome-path.ts");
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "ovis"), tailscaleOwner: null });
  const base = `http://127.0.0.1:${server.port}`;
  async function cards() { const response = await fetch(`${base}/api/pane/cards?pane_id=${encodeURIComponent(paneId)}`); assert.equal(response.status, 200); return (await response.json()).cards; }
  async function dispatch(mode) { herdr(["pane", "send-text", paneId, `/card-qa ${mode}`]); herdr(["pane", "send-keys", paneId, "enter"]); }
  await Bun.sleep(1000); await dispatch("complete");
  await until(async () => (await cards()).length === 1, "actual process/session card discovery");
  writeFileSync(join(evidence, "process-info.json"), JSON.stringify(await (await load("server/herdr/client.ts")).paneProcessInfo(paneId), null, 2) + "\n");
  const first = (await cards())[0]; assert.equal(first.card.fields.find(f => f.label === "State").value, "running");
  writeFileSync(join(evidence, "start-card.json"), JSON.stringify(first, null, 2) + "\n");
  browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "en-US" });
  await context.addInitScript(() => localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", theme: "dark", alertInApp: false })));
  page = await context.newPage(); page.on("pageerror", e => errors.push(e.message));
  await page.goto(`${base}/?pane=${encodeURIComponent(paneId)}`);
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  const firstCard = page.locator(".pi-card").filter({ has: page.getByRole("heading", { name: "Background job bg-1", exact: true }) });
  await firstCard.getByRole("button", { name: "Cancel job" }).waitFor({ timeout: 25000 });
  await firstCard.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(evidence, "desktop-running.png") });
  writeFileSync(join(root, "release"), "complete now\n");
  await until(async () => (await cards())[0]?.card.fields.some(f => f.label === "State" && f.value === "done"), "real child completion");
  await firstCard.getByText("done", { exact: true }).waitFor(); assert.equal(await firstCard.getByRole("button").count(), 0);
  await page.screenshot({ path: join(evidence, "desktop-completed.png") });
  await dispatch("cancel");
  await until(async () => (await cards()).length === 2, "second real job");
  const cancelCard = page.locator(".pi-card").filter({ has: page.getByRole("heading", { name: "Background job bg-2", exact: true }) });
  await cancelCard.getByRole("button", { name: "Cancel job" }).waitFor();
  await cancelCard.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(evidence, "desktop-cancel-ready.png") });
  await page.setViewportSize({ width: 390, height: 844 }); await Bun.sleep(1200);
  await cancelCard.scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no phone page overflow");
  const box = await cancelCard.boundingBox(); assert.ok(box && box.x >= 0 && box.x + box.width <= 390, "phone card fits");
  await page.screenshot({ path: join(evidence, "phone-running.png") });
  const beforeCancel = (await cards()).find(i => i.card.title === "Background job bg-2");
  const delivered = page.waitForResponse(r => r.url().endsWith("/api/pane/cards/action") && r.status() === 200);
  await cancelCard.getByRole("button", { name: "Cancel job" }).click(); await delivered;
  await until(async () => (await cards()).some(i => i.card.title === "Background job bg-2" && i.card.fields.some(f => f.label === "State" && f.value === "aborted")), "card button cancels real child");
  await cancelCard.getByText("aborted", { exact: true }).waitFor(); assert.equal(await cancelCard.getByRole("button").count(), 0);
  await page.screenshot({ path: join(evidence, "phone-cancelled.png") });
  await page.setViewportSize({ width: 1440, height: 1000 }); await Bun.sleep(500); await cancelCard.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(evidence, "desktop-cancelled.png") });
  const replay = await page.evaluate(async ({ paneId, item }) => {
    const response = await fetch("/api/pane/cards/action", { method: "POST", headers: { "content-type": "application/json", "x-herdr-machine": "1" }, body: JSON.stringify({ pane_id: paneId, card_id: item.card.id, revision: item.revision, binding: item.binding, action_id: "cancel" }) }); return response.status;
  }, { paneId, item: beforeCancel }); assert.equal(replay, 409);
  const beforeReload = await cards();
  herdr(["pane", "send-text", paneId, "/reload"]); herdr(["pane", "send-keys", paneId, "enter"]);
  await until(async () => { const updated = await cards(); return updated.length === 2 && updated.every(i => beforeReload.some(old => old.card.id === i.card.id && old.revision !== i.revision)); }, "real reload reconstructs terminal cards");
  const afterReload = await cards(); assert.ok(afterReload.every(i => i.card.actions.length === 0));
  const events = jsonl(join(root, "events.jsonl")), children = jsonl(join(root, "children.jsonl"));
  assert.equal(events.filter(e => e.type === "action").length, 1); assert.equal(children.filter(c => c.event === "started").length, 2);
  assert.equal(children.filter(c => c.event === "completed").length, 1); assert.equal(children.filter(c => c.event === "SIGTERM").length, 1);
  assert.deepEqual(errors, []);
  const finalCards = await cards();
  herdr(["pane", "send-text", paneId, "/new"]); herdr(["pane", "send-keys", paneId, "enter"]);
  await until(() => JSON.parse(readFileSync(join(root, "ready.json"), "utf8")).sessionFile !== ready.sessionFile, "real new session");
  assert.deepEqual(await cards(), [], "new session has no cards from previous session");
  const result = { ok: true, reloadRestored: true, newSessionIsolated: true, root, ovis, b1Revision: "3d893142f1ab2c669e9aaf8e1e07befec5d387a0", bridgeSha256: createHash("sha256").update(readFileSync(bridge)).digest("hex"), herdrIntegrationSha256: createHash("sha256").update(readFileSync(herdrIntegration)).digest("hex"), piVersion: JSON.parse(readFileSync(join(piRoot, "package.json"), "utf8")).version, revision: execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), paneId, port: server.port, ready, browser: browser.version(), errors, children, finalCards, events, staleReplayStatus: replay, fixture: "Installed Pi 1.5.0 CLI TUI; real Herdr discovery and HTTP server; locally bundled B1 bridge; actual B2 jobs with deterministic local child process, not provider-backed agents. Seed conversation and follow-up trigger suppression are QA-only." };
  writeFileSync(join(evidence, "browser-results.json"), JSON.stringify(result, null, 2) + "\n");
  console.log("PASS real Pi start/completion and Ovis-button cancellation, desktop/phone, stale replay", JSON.stringify({ root, paneId, port: server.port, pid: ready.pid }));
} finally {
  if (page) { await page.screenshot({ path: join(evidence, "last-page.png") }); writeFileSync(join(evidence, "last-page.txt"), await page.locator("body").innerText()); }
  await browser?.close(); server?.stop();
  if (paneId) {
    try { writeFileSync(join(evidence, "discovery.json"), JSON.stringify({ process: await (await load("server/herdr/client.ts")).paneProcessInfo(paneId), agent: await (await load("server/herdr/client.ts")).agentGet(paneId), transcript: await (await load("server/pi.ts")).piTranscriptPath(paneId) }, null, 2) + "\n"); } catch (e) { console.error(e); }
    try { writeFileSync(join(evidence, "terminal.json"), JSON.stringify(herdr(["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", "160"]), null, 2) + "\n"); } catch {} }
  if (existsSync(join(root, "config/herdr/sessions", process.env.HERDR_TEST_SESSION, "herdr.sock"))) herdr(["server", "stop"]);
  writeFileSync(join(evidence, "qa-commands.json"), JSON.stringify(commands, null, 2) + "\n");
  console.log(`Isolated diagnostics retained at ${root}`);
}

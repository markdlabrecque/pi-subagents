// Run with Bun from an isolated, built Ovis archive. Never uses a live Herdr session.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const repo = resolve(import.meta.dirname, "..");
const ovis = process.env.OVIS_QA_DIR;
if (!ovis || !resolve(ovis).startsWith(resolve(tmpdir()) + "/") || existsSync(join(ovis, ".git")) || !existsSync(join(ovis, "dist/index.html"))) throw new Error("OVIS_QA_DIR must name an isolated, built Ovis archive under the temporary directory");
const root = mkdtempSync(join(tmpdir(), "pi-pane-browser-"));
const evidence = join(repo, "evidence/pane-dashboard");
mkdirSync(evidence, { recursive: true });
// Drop inherited pane/child identity before loading Ovis's own isolated test helper.
for (const name of Object.keys(process.env)) if (/^(HERDR|OMO|SENPI|PI)_/.test(name)) delete process.env[name];
Object.assign(process.env, {
  HERDR_ENV: "1", HERDR_TEST_SESSION: `pi-pane-${process.pid}`,
  XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
  OVIS_STATE_DIR: join(root, "ovis"), PI_CODING_AGENT_DIR: join(root, "agent"),
  PI_SUBAGENTS_STATE_DIR: join(root, "subagents"), PI_SUBAGENTS_FIXTURE_DIR: join(root, "project"),
});
process.chdir(ovis);
const load = p => import(pathToFileURL(join(ovis, p)).href);
const commandLog = [];
function herdr(args) {
  const full = ["herdr", "--session", process.env.HERDR_TEST_SESSION, ...args];
  const result = Bun.spawnSync(full, { env: process.env, stdout: "pipe", stderr: "pipe" });
  commandLog.push({ command: full, exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() });
  assert.equal(result.exitCode, 0, JSON.stringify(commandLog.at(-1)));
  return result.stdout.length ? JSON.parse(result.stdout.toString()) : null;
}
async function until(check, label) {
  for (const end = Date.now() + 15000; !await check();) {
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await Bun.sleep(50);
  }
}
let browser, server, fixture;
const errors = [];
try {
  await load("scripts/test-herdr.ts");
  const { workspaceCreate } = await load("server/herdr/client.ts");
  const workspace = await workspaceCreate({ cwd: repo, label: "Pi subagent dashboard QA" });
  herdr(["plugin", "link", repo, "--enabled"]);
  const opened = herdr(["plugin", "pane", "open", "--plugin", "markdlabrecque.pi-subagents", "--entrypoint", "subagents", "--workspace", workspace.workspace.workspace_id, "--env", `PI_SUBAGENTS_STATE_DIR=${process.env.PI_SUBAGENTS_STATE_DIR}`, "--focus"]);
  console.log("Plugin pane response", JSON.stringify(opened));
  const paneId = opened.result?.plugin_pane?.pane?.pane_id;
  assert.ok(paneId, "plugin open returns a pane handle");
  fixture = Bun.spawn([Bun.which("node"), join(repo, "scripts/pane-dashboard-fixture.mjs")], { env: process.env, stdout: Bun.file(join(root, "fixture.log")), stderr: Bun.file(join(root, "fixture.log")) });
  await until(() => existsSync(join(root, "project/ready")), "real background fixtures ready");
  const { createServer } = await load("server/index.ts");
  const { chromium } = await load("node_modules/playwright-core/index.mjs");
  const { chromePath } = await load("scripts/chrome-path.ts");
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "ovis"), tailscaleOwner: null });
  browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "en-US" });
  await context.addInitScript(id => {
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" }));
    localStorage.setItem(`ovis:view:${id}`, "terminal");
  }, paneId);
  const page = await context.newPage();
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.port}/?pane=${encodeURIComponent(paneId)}`);
  await page.locator(".conn-live").waitFor({ timeout: 15000 });
  const terminal = page.locator(".xterm-screen");
  await terminal.first().waitFor();
  // The real xterm DOM rows confirm parsed terminal output before capture.
  await until(async () => (await page.locator(".xterm-rows").allTextContents()).join(" ").includes("PI SUBAGENTS"), "dashboard parsed by Ovis xterm");
  await Bun.sleep(1200);
  await page.screenshot({ path: join(evidence, "desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await Bun.sleep(1500);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "phone has no page overflow");
  await page.screenshot({ path: join(evidence, "phone.png") });
  // Use Ovis's terminal input, not a mock button, to confirm and cancel the selected job.
  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.type("c");
  await until(async () => (await page.locator(".xterm-rows").allTextContents()).join(" ").includes("Cancel selected job?"), "cancellation confirmation");
  await page.screenshot({ path: join(evidence, "phone-confirm.png") });
  await page.keyboard.type("y");
  await until(() => JSON.parse(readFileSync(join(root, "subagents/state.json"), "utf8")).jobs.every(j => j.status !== "running"), "owner consumes cancellation");
  await Bun.sleep(1200);
  await page.screenshot({ path: join(evidence, "phone-cancelled.png") });
  assert.deepEqual(errors, []);
  const jobs = JSON.parse(readFileSync(join(root, "subagents/state.json"), "utf8"));
  assert.equal(jobs.jobs.find(j => j.agent === "reviewer").status, "done");
  const cancelled = jobs.jobs.find(j => j.agent === "implementor");
  assert.equal(cancelled.status, "aborted");
  assert.equal(existsSync(join(root, "subagents/cancel", cancelled.id)), false, "cancel request is cleaned up");
  const revision = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const result = { root, ovis, revision, paneId, port: server.port, browser: browser.version(), browserErrors: errors, jobs, commands: commandLog };
  writeFileSync(join(evidence, "browser-results.json"), JSON.stringify(result, null, 2) + "\n");
  console.log("PASS desktop, phone, cancellation via Ovis terminal; no browser errors", JSON.stringify({ root, paneId, port: server.port }));
} finally {
  await browser?.close(); server?.stop();
  if (fixture) { fixture.kill("SIGTERM"); await fixture.exited; }
  if (existsSync(join(root, "config/herdr/sessions", process.env.HERDR_TEST_SESSION, "herdr.sock"))) herdr(["server", "stop"]);
  writeFileSync(join(evidence, "qa-commands.json"), JSON.stringify(commandLog, null, 2) + "\n");
  console.log(`Isolated diagnostics retained at ${root}`);
}

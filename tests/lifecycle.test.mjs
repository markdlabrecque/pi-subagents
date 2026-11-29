import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { EventEmitter, once } from "node:events";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const inheritedChildEnv = Object.fromEntries(["PI_SUBAGENT_CHILD", "PI_WORKFLOW_ID", "PI_WORKFLOW_ROLE", ...Object.keys(process.env).filter(key => key.startsWith("HERDR_") || key.startsWith("HC_") || key.startsWith("ORCA_") || key === "PI_SUBAGENT_READ_ONLY_TOOLS")].map(key => [key, process.env[key]]));
for (const key of Object.keys(inheritedChildEnv)) delete process.env[key];
test.after(() => { for (const [key, value] of Object.entries(inheritedChildEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
const root = path.resolve(import.meta.dirname, "..");
const index = await readFile(path.join(root, "index.ts"), "utf8");
const widgetLayout = await readFile(path.join(root, "widget-layout.ts"), "utf8");
const globalNodeModules = spawnSync("npm", ["root", "-g"], { encoding: "utf8" }).stdout.trim();
const localPiRoot = path.join(os.homedir(), ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
const piRoot = process.env.PI_TEST_AGENT_ROOT ?? await stat(path.join(localPiRoot, "package.json")).then(() => localPiRoot, () => path.join(globalNodeModules, "@earendil-works", "pi-coding-agent"));
const piRequire = createRequire(path.join(piRoot, "package.json"));
const createJiti = piRequire("jiti");
// Support both nested npm dependencies and Pi's flattened release installation.
const nodeModules = existsSync(path.join(piRoot, "node_modules", "@earendil-works", "pi-ai")) ? path.join(piRoot, "node_modules") : path.resolve(piRoot, "../..");
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
  "@earendil-works/pi-coding-agent": path.join(piRoot, "dist", "index.js"),
  "@earendil-works/pi-ai": path.join(nodeModules, "@earendil-works", "pi-ai", "dist", "compat.js"),
  "@earendil-works/pi-tui": path.join(nodeModules, "@earendil-works", "pi-tui", "dist", "index.js"),
  typebox: piRequire.resolve("typebox"),
} });
const testAgentDir = await mkdtemp(path.join(os.tmpdir(), "pi-test-agent-runtime-"));
const inheritedAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = testAgentDir;
const subagentModule = await jiti.import(path.join(root, "index.ts"));
// Keep dispatch-time config reads isolated from the user's real agent directory too.
test.after(async () => {
  if (inheritedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = inheritedAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

async function hookFixture(t, readOnly, bridge = false) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-unguarded-child-"));
  const coord = path.join(cwd, "coord");
  await mkdir(coord);
  const saved = { PI_SUBAGENT_ID: process.env.PI_SUBAGENT_ID, PI_SUBAGENT_COORD_DIR: process.env.PI_SUBAGENT_COORD_DIR, PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD, PI_SUBAGENT_READ_ONLY_TOOLS: process.env.PI_SUBAGENT_READ_ONLY_TOOLS, PI_SUBAGENT_BRIDGE_DIR: process.env.PI_SUBAGENT_BRIDGE_DIR };
  Object.assign(process.env, { PI_SUBAGENT_ID: "stage-two", PI_SUBAGENT_COORD_DIR: coord, PI_SUBAGENT_CHILD: "1" });
  if (bridge) process.env.PI_SUBAGENT_BRIDGE_DIR = cwd;
  else delete process.env.PI_SUBAGENT_BRIDGE_DIR;
  if (readOnly === undefined) delete process.env.PI_SUBAGENT_READ_ONLY_TOOLS;
  else process.env.PI_SUBAGENT_READ_ONLY_TOOLS = readOnly;
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(cwd, { recursive: true, force: true });
  });
  const hooks = new Map();
  const fresh = createJiti(import.meta.url, { moduleCache: false });
  (await fresh.import(path.join(root, "child-guard.ts"))).default({ on(name, handler) { hooks.set(name, handler); } });
  const call = async (toolName, input, toolCallId) => hooks.get("tool_call")?.({ toolName, input, toolCallId }, { cwd });
  const result = async (toolName, toolCallId) => hooks.get("tool_result")?.({ toolName, toolCallId, content: [{ type: "text", text: "ok" }], isError: false }, { cwd });
  return { cwd, coord, call, result };
}

for (const toolName of ["edit", "write"]) {
  for (const owner of ["preexisting", "stage-one"]) {
    test(`child ${toolName} permits formerly ${owner} files`, async t => {
      const f = await hookFixture(t);
      const file = path.join(f.cwd, "shared.txt");
      await writeFile(file, "prior stage\n");
      await writeFile(path.join(f.coord, "registry.json"), JSON.stringify({ roots: [f.cwd], owners: { [file]: owner } }));
      const decision = await f.call(toolName, { path: file }, "direct");
      assert.notEqual(decision?.block, true, decision?.reason);
      await writeFile(file, "next stage\n");
      assert.notEqual((await f.result(toolName, "direct"))?.isError, true);
      assert.equal(await readFile(file, "utf8"), "next stage\n");
    });
  }
}

test("child shell modifications are not restored or reported as lock failures", async t => {
  const f = await hookFixture(t);
  const file = path.join(f.cwd, "shared.txt");
  await writeFile(file, "prior stage\n");
  await writeFile(path.join(f.coord, "registry.json"), JSON.stringify({ roots: [f.cwd], owners: { [file]: "stage-one" } }));
  assert.notEqual((await f.call("bash", { command: "stub mutation" }, "shell"))?.block, true);
  const shell = spawnSync("sh", ["-c", 'printf "next stage\\n" > shared.txt'], { cwd: f.cwd });
  assert.equal(shell.status, 0);
  const result = await f.result("bash", "shell");
  assert.equal(await readFile(file, "utf8"), "next stage\n", "shell output must survive tool_result");
  assert.notEqual(result?.isError, true);
});

test("child permits multiple bash calls in one turn without coordination files", async t => {
  const f = await hookFixture(t);
  await writeFile(path.join(f.coord, "registry.json"), JSON.stringify({ roots: [f.cwd], owners: {} }));
  assert.notEqual((await f.call("bash", { command: "true" }, "first"))?.block, true);
  // Sibling calls must not wait on a mutation mutex held by the first call.
  const sibling = await f.call("bash", { command: "true" }, "second");
  await f.result("bash", "first");
  assert.notEqual(sibling?.block, true, sibling?.reason);
  await f.result("bash", "second");
  assert.notEqual((await f.call("bash", { command: "true" }, "third"))?.block, true);
  await f.result("bash", "third");
  await assert.rejects(stat(path.join(f.coord, "mutation.mutex")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(f.coord, "failure-stage-two.txt")), { code: "ENOENT" });
});

test("nested delegation remains blocked without ownership coordination", async t => {
  const f = await hookFixture(t);
  await rm(f.coord, { recursive: true });
  const decision = await f.call("subagent", { agent: "worker", task: "nested" }, "nested");
  assert.equal(decision?.block, true);
  assert.match(decision.reason, /sub.?subagents|nested|cannot delegate/i);
});
for (const allowed of ["read,grep,find,ls", "read", "none"]) {
  test(`read-only child enforces its allowlist (${allowed}) even for resumed tools`, async t => {
    const f = await hookFixture(t, allowed);
    for (const tool of ["read", "grep", "find", "ls", "bash", "edit", "write", "subagent", "herdr_pane", "custom_tool"]) {
      assert.equal((await f.call(tool, {}, "resumed"))?.block === true, !allowed.split(",").includes(tool), tool);
    }
  });
}
test("interactive Orca children exclude delegation tools even on resumed sessions", async t => {
  const f = await hookFixture(t, undefined, true);
  for (const tool of ["subagent", "herdr_layout", "herdr_agent", "herdr_pane"]) assert.equal((await f.call(tool, {}, tool))?.block, true);
  assert.notEqual((await f.call("read", {}, "read"))?.block, true);
});
const maxTokensOverride = await jiti.import(path.join(root, "max-tokens-override.ts"));

function registerProfiles(pi) {
  const prior = process.env.PI_SUBAGENT_PROFILES;
  process.env.PI_SUBAGENT_PROFILES = "1";
  try { subagentModule.default(pi); } finally {
    if (prior === undefined) delete process.env.PI_SUBAGENT_PROFILES; else process.env.PI_SUBAGENT_PROFILES = prior;
  }
}

test("terminal API remains present and workflow API is additive", () => {
  for (const field of ["agent:", "task:", "tasks:", "chain:"]) assert.match(index, new RegExp(field));
  for (const action of ["run", "list", "cancel", "closeAgent", "closeWorkflow"]) assert.match(index, new RegExp(`\\\"${action}\\\"`));
  assert.match(index, /workflowLifecycle \? .* : `\$\{runId\}-\$\{index \+ 1\}`/);
});

test("active agents use a responsive horizontal boxed-card widget", () => {
  assert.match(index, /setWidget\("subagents", \(_tui, theme\) =>/);
  assert.match(index, /renderAgentGrid\(cards, width/);
  assert.match(widgetLayout, /MIN_CARD_WIDTH/);
  assert.match(widgetLayout, /widthsForRow/);
  assert.match(widgetLayout, /join\(" "\.repeat\(GAP\)\)/);
  for (const border of ["┌", "┐", "└", "┘", "│"]) assert.ok(widgetLayout.includes(border));
  assert.match(widgetLayout, /truncateToWidth\(joined, width, ""\)/);
  assert.match(index, /currentToolStartedAt = Date\.now\(\)/);
  assert.match(index, /currentToolElapsed:/);
  assert.match(widgetLayout, /thinking\.\.\./);
  assert.doesNotMatch(widgetLayout, /card\.task/);
});

test("workflow owner and session handles are stable", () => {
  assert.match(index, /safeId\(params\.workflowId!\).*safeId\(params\.agentId!\)/);
  assert.match(index, /existing\?\.sessionFile/);
  assert.match(index, /args\.push\("--session", existing\.sessionFile\)/);
  assert.match(index, /PI_SUBAGENT_ID: id/);
});

test("max-token resolution honors per-call, resumed, and profile precedence", () => {
  const { resolveMaxTokens, clampMaxTokens } = subagentModule;
  assert.equal(resolveMaxTokens({ perCall: 1024, existing: 2048, profile: 4096 }), 1024, "per-call wins");
  assert.equal(resolveMaxTokens({ existing: 2048, profile: 4096 }), 2048, "resumed workflow agent keeps its prior limit");
  assert.equal(resolveMaxTokens({ profile: 4096 }), 4096, "profile supplies the final default");
  assert.equal(resolveMaxTokens({ perCall: -1, profile: 4096 }), 4096, "invalid override is ignored");
  assert.equal(clampMaxTokens(65536, 32768), 32768, "limit never exceeds selected model maximum");
  assert.equal(clampMaxTokens(4096, undefined), 4096);
  assert.equal(clampMaxTokens(0, 32768), undefined);
});

test("tool schemas preserve scope, thinking, and maxTokens validation", async () => {
  const { Check } = await import(piRequire.resolve("typebox/value"));
  const tools = new Map();
  registerProfiles({ events: { on() {} }, on() {}, registerCommand() {}, registerTool(tool) { tools.set(tool.name, tool); } });
  const params = tools.get("subagent").parameters;
  const profiles = tools.get("list_agent_profiles").parameters;
  for (const scope of ["user", "project", "both"]) {
    assert.equal(Check(params, { agentScope: scope }), true);
    assert.equal(Check(profiles, { agentScope: scope }), true);
  }
  for (const scope of ["invalid", 1, null, {}]) {
    assert.equal(Check(params, { agentScope: scope }), false);
    assert.equal(Check(profiles, { agentScope: scope }), false);
  }
  assert.equal(Check(params, {}), true);
  assert.equal(Check(profiles, {}), true);
  assert.equal(params.properties.agentScope.default, "user");
  assert.equal(profiles.properties.agentScope.default, "user");
  for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max", "invalid", 1, null]) {
    const valid = typeof thinking === "string" && thinking !== "invalid";
    assert.equal(Check(params, { thinking }), valid);
    for (const mode of ["tasks", "chain"]) {
      assert.equal(Check(params, { [mode]: [{ agent: "worker", task: "work", cwd: os.tmpdir(), thinking }] }), valid);
    }
  }
  for (const maxTokens of [1, 4096, 0, -1, 1.5, "4096", null]) {
    const valid = Number.isInteger(maxTokens) && maxTokens > 0;
    assert.equal(Check(params, { maxTokens }), valid);
    for (const mode of ["tasks", "chain"]) {
      assert.equal(Check(params, { [mode]: [{ agent: "worker", task: "work", cwd: os.tmpdir(), maxTokens }] }), valid);
    }
  }
  for (const schema of [params.properties.agentScope, params.properties.thinking, params.properties.action, params.properties.lifecycle]) {
    assert.equal(schema.type, "string");
    assert.ok(Array.isArray(schema.enum), "retain provider-compatible string enums");
  }
});

test("dispatch requires explicit non-blank cwd for every task before starting a job", async () => {
  const { Check } = await import(piRequire.resolve("typebox/value"));
  const prior = process.env.PI_SUBAGENT_PROFILES;
  try {
    for (const profiles of [false, true]) {
      if (profiles) process.env.PI_SUBAGENT_PROFILES = "1"; else delete process.env.PI_SUBAGENT_PROFILES;
      const tools = new Map();
      subagentModule.default({ events: { on() {} }, on() {}, registerCommand() {}, registerTool(tool) { tools.set(tool.name, tool); } });
      const tool = tools.get("subagent");
      const task = { task: "work", ...(profiles ? { agent: "worker" } : {}) };
      const ctx = { cwd: os.tmpdir(), hasUI: false };
      for (const cwd of [undefined, "", " \t\n", null, 1]) {
        const entry = { ...task, ...(cwd === undefined ? {} : { cwd }) };
        for (const input of [entry, { tasks: [entry] }, { chain: [entry] }, { tasks: [{ ...task, cwd: os.tmpdir() }, entry] }, { ...entry, lifecycle: "workflow", workflowId: "w", agentId: "a" }]) {
          for (const background of [false, true]) {
            await assert.rejects(tool.execute("cwd", { ...input, background }, undefined, undefined, ctx), /requires an explicit, non-blank cwd/);
          }
        }
        for (const mode of ["tasks", "chain"]) assert.equal(Check(tool.parameters, { [mode]: [entry] }), false);
      }
      for (const cwd of [os.tmpdir(), "."]) {
        assert.equal(Check(tool.parameters, { ...task, cwd }), true);
        for (const mode of ["tasks", "chain"]) assert.equal(Check(tool.parameters, { [mode]: [{ ...task, cwd }] }), true);
      }
      const listed = await tool.execute("list", { action: "list" }, undefined, undefined, ctx);
      assert.match(listed.content[0].text, /No background jobs/);
    }
  } finally {
    if (prior === undefined) delete process.env.PI_SUBAGENT_PROFILES; else process.env.PI_SUBAGENT_PROFILES = prior;
  }
});

test("profile listing and management return complete tool results", async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-tool-results-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const tools = new Map();
  registerProfiles({ events: { on() {} }, on() {}, registerCommand() {}, registerTool(tool) { tools.set(tool.name, tool); } });
  const ctx = { cwd, hasUI: false };
  const listed = await tools.get("list_agent_profiles").execute("profiles", { agentScope: "project" }, undefined, undefined, ctx);
  assert.ok(Object.hasOwn(listed, "details"), "Pi requires a details field even without structured data");
  assert.deepEqual(listed.content, [{ type: "text", text: "No agent profiles found.\nProject agents directory: none" }]);
  const closed = await tools.get("subagent").execute("close", { action: "closeWorkflow", workflowId: "issue-6-nonexistent" }, undefined, undefined, ctx);
  assert.equal(closed.content[0].type, "text");
  assert.equal(closed.details.mode, "management");
});

test("profile maxTokens handles absent and invalid numeric values", async t => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-profile-token-boundaries-"));
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  t.after(async () => {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  });
  await mkdir(path.join(agentDir, "agents"));
  const cases = [undefined, "0", "-1", "1.5", "NaN", "Infinity", "9007199254740992", "1", "4096"];
  for (const [i, value] of cases.entries()) {
    await writeFile(path.join(agentDir, "agents", `${i}.md`), `---\nname: case-${i}\ndescription: boundary test\n${value === undefined ? "" : `maxTokens: ${value}\n`}---\nwork`);
  }
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const { discoverAgents } = await jiti.import(path.join(root, "agents.ts"));
  const profiles = discoverAgents(agentDir, "user").agents;
  for (const [i, value] of cases.entries()) {
    const profile = profiles.find(profile => profile.name === `case-${i}`);
    assert.ok(profile);
    assert.equal(profile.maxTokens, value === "1" ? 1 : value === "4096" ? 4096 : undefined);
  }
});

test("profile maxTokens accepts only positive integers", async () => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-subagent-agent-profile-"));
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    await mkdir(path.join(agentDir, "agents"));
    await writeFile(path.join(agentDir, "agents", "valid.md"), "---\nname: valid\ndescription: valid profile\nmaxTokens: 4096\n---\nvalid");
    await writeFile(path.join(agentDir, "agents", "invalid.md"), "---\nname: invalid\ndescription: invalid profile\nmaxTokens: -1\n---\ninvalid");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const agentsModule = await jiti.import(path.join(root, "agents.ts"));
    const profiles = agentsModule.discoverAgents(agentDir, "user").agents;
    assert.equal(profiles.find(profile => profile.name === "valid")?.maxTokens, 4096);
    assert.equal(profiles.find(profile => profile.name === "invalid")?.maxTokens, undefined);
  } finally {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  }
});

const agentProviders = Symbol.for("pi-subagents.agent-providers");

async function withAgentDiscovery(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agent-discovery-"));
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  const priorRegistry = Object.getOwnPropertyDescriptor(globalThis, agentProviders);
  try {
    const userDir = path.join(dir, "user");
    const cwd = path.join(dir, "project");
    await mkdir(path.join(userDir, "agents"), { recursive: true });
    await mkdir(path.join(cwd, ".pi", "agents"), { recursive: true });
    process.env.PI_CODING_AGENT_DIR = userDir;
    globalThis[agentProviders] = new Map();
    const { discoverAgents } = await jiti.import(path.join(root, "agents.ts"));
    const profile = (name, overrides = {}) => ({
      name, description: "provider profile", systemPrompt: "Stage instructions.",
      source: "user", filePath: `/provider/${name}.md`, ...overrides,
    });
    const writeProfile = (source, name) => writeFile(
      path.join(source === "user" ? userDir : path.join(cwd, ".pi"), "agents", `${name}.md`),
      `---\nname: ${name}\ndescription: ${source} file profile\n---\n${source} instructions.`,
    );
    await run({ discover: scope => discoverAgents(cwd, scope), profile, writeProfile });
  } finally {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
    if (priorRegistry) Object.defineProperty(globalThis, agentProviders, priorRegistry);
    else delete globalThis[agentProviders];
    await rm(dir, { recursive: true, force: true });
  }
}

test("provider discovery includes live user profiles in user and both scopes", async () => {
  await withAgentDiscovery(async ({ discover, profile }) => {
    assert.deepEqual(discover("user").agents, []);
    const agent = profile("my-extension:worker", { tools: ["read", "edit"], model: "provider/model", thinking: "high", maxTokens: 4096 });
    let calls = 0;
    globalThis[agentProviders].set("my-extension", () => { calls++; return [agent]; });
    for (const scope of ["user", "both"]) assert.deepEqual(discover(scope).agents, [agent]);
    agent.systemPrompt = "Updated instructions.";
    assert.equal(discover("user").agents[0].systemPrompt, "Updated instructions.");
    assert.equal(calls, 3, "providers are evaluated on each discovery, not cached");
  });
});

test("file profiles retain user and project precedence over provider profiles", async () => {
  await withAgentDiscovery(async ({ discover, profile, writeProfile }) => {
    globalThis[agentProviders].set("stages", () => [profile("shared"), profile("provider-only")]);
    await writeProfile("user", "shared");
    await writeProfile("project", "shared");
    assert.equal(discover("user").agents.find(a => a.name === "shared").description, "user file profile");
    const both = discover("both").agents;
    assert.equal(both.find(a => a.name === "shared").source, "project");
    assert.equal(both.find(a => a.name === "shared").description, "project file profile");
    assert.equal(both.filter(a => a.name === "shared").length, 1);
    assert.equal(both.find(a => a.name === "provider-only").source, "user");
  });
});

test("project-only discovery never invokes user providers", async () => {
  await withAgentDiscovery(async ({ discover, writeProfile }) => {
    let calls = 0;
    globalThis[agentProviders].set("stages", () => { calls++; throw new Error("must not run"); });
    await writeProfile("user", "user-only");
    await writeProfile("project", "project-only");
    const result = discover("project");
    assert.deepEqual(result.agents.map(a => a.name), ["project-only"]);
    assert.ok(result.projectAgentsDir.endsWith(path.join(".pi", "agents")));
    assert.equal(calls, 0);
  });
});

test("provider discovery isolates failures and rejects malformed entries", async () => {
  await withAgentDiscovery(async ({ discover, profile, writeProfile }) => {
    await writeProfile("user", "file-only");
    for (const registry of [undefined, {}, []]) {
      globalThis[agentProviders] = registry;
      assert.deepEqual(discover("user").agents.map(a => a.name), ["file-only"]);
    }
    const throwingEntry = Object.defineProperty({}, "name", { get() { throw new Error("bad getter"); } });
    globalThis[agentProviders] = new Map([
      ["throws", () => { throw new Error("provider failed"); }],
      ["not-callable", 42],
      ["not-array", () => ({})],
      ["malformed", () => [null, 42, {}, throwingEntry,
        ...[ { name: "" }, { description: 42 }, { systemPrompt: null }, { filePath: null },
          { source: "project" }, { tools: "read" }, { tools: [42] }, { model: 42 },
          { thinking: "invalid" }, { maxTokens: -1 }, { maxTokens: 1.5 },
        ].map(overrides => profile("invalid", overrides)),
        profile("valid-after-invalid"),
      ]],
      ["healthy", () => [profile("healthy")]],
    ]);
    assert.deepEqual(discover("user").agents.map(a => a.name).sort(), ["file-only", "healthy", "valid-after-invalid"]);
  });
});

test("child max-token override clamps runtime models and terminal calls stay unchanged without a limit", () => {
  const model = { maxTokens: 32768 };
  assert.equal(maxTokensOverride.applyMaxTokens(model, 65536), 32768);
  assert.equal(model.maxTokens, 32768);
  assert.equal(maxTokensOverride.applyMaxTokens(model, -1), undefined);
  assert.match(index, /if \(maxTokens !== undefined\) args\.push\("--extension", MAX_TOKENS_OVERRIDE\)/);
  assert.match(index, /if \(maxTokens !== undefined\) env\.PI_SUBAGENT_MAX_TOKENS = String\(maxTokens\)/);
  assert.equal(subagentModule.resolveMaxTokens({}), undefined, "terminal calls without a profile or per-call limit preserve model defaults");
});

test("agent widget has no development-workflow telemetry", () => {
  assert.doesNotMatch(index, /development-workflow:agent/);
  assert.match(index, /setWidget\("subagents", \(_tui, theme\) =>/);
});

test("other extensions offer profiles through the global provider map", async () => {
  const agentsModule = await jiti.import(path.join(root, "agents.ts"));
  const key = Symbol.for("pi-subagents.agent-providers");
  const saved = globalThis[key];
  try {
    globalThis[key] = new Map([
      ["ok", () => [{ name: "ext:worker", description: "d", tools: ["read", "bash"], thinking: "high", systemPrompt: "Do it.", filePath: "/x/worker.md" }]],
      ["bad-thinking", () => [{ name: "ext:bad", description: "d", thinking: "huge", systemPrompt: "x" }]],
      ["throws", () => { throw new Error("boom"); }],
      ["not-a-list", () => "nope"],
    ]);
    const { agents } = agentsModule.discoverAgents(os.tmpdir(), "user");
    const worker = agents.find(a => a.name === "ext:worker");
    assert.ok(worker);
    assert.deepEqual(worker.tools, ["read", "bash"]);
    assert.equal(worker.thinking, "high");
    assert.equal(worker.source, "user");
    assert.equal(worker.systemPrompt, "Do it.");
    assert.equal(agents.find(a => a.name === "ext:bad"), undefined);
    assert.doesNotMatch(await readFile(path.join(root, "agents.ts"), "utf8"), /development-workflow/);
  } finally {
    if (saved === undefined) delete globalThis[key]; else globalThis[key] = saved;
  }
});

test("exceptional workflow timing distinguishes pre-persist and resumed attempts", () => {
  const endedAt = Date.parse("2026-08-13T12:00:10.000Z");
  const startedAt = endedAt - 4_000;
  const lastEndedAt = new Date(startedAt - 6_000).toISOString();
  const beforePersist = { activeRunMs: 1_000, idleWaitingMs: 2_000, lastEndedAt };
  assert.equal(subagentModule.settleExceptionalWorkflowTiming(beforePersist, startedAt, endedAt, false), true);
  assert.deepEqual(beforePersist, { activeRunMs: 5_000, idleWaitingMs: 8_000, lastEndedAt });

  const resumed = { activeRunMs: 1_000, idleWaitingMs: 8_000, lastEndedAt };
  assert.equal(subagentModule.settleExceptionalWorkflowTiming(resumed, startedAt, endedAt, true), true);
  assert.deepEqual(resumed, { activeRunMs: 5_000, idleWaitingMs: 8_000, lastEndedAt }, "a persisted resume already charged its idle interval");
  assert.equal(subagentModule.settleExceptionalWorkflowTiming(resumed, undefined, endedAt, false), false, "setup failures before a run starts do not invent active timing");
});

test("workflow setup failures retain their original error", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-subagent-setup-failure-"));
  const workflowId = `setup-failure-${process.pid}-${Date.now()}`;
  const runDir = path.join(os.tmpdir(), "pi-subagents", `workflow-${workflowId}`);
  const workflowDir = path.join(testAgentDir, "runtime", "subagent-workflows", workflowId);
  const tools = new Map();
  try {
    await mkdir(path.join(cwd, ".pi", "agents"), { recursive: true });
    await writeFile(path.join(cwd, ".pi", "agents", "researcher.md"), "---\nname: researcher\ndescription: test profile\n---\nResearch only.\n");
    await mkdir(workflowDir, { recursive: true });
    const priorEnd = "2026-08-13T12:00:00.000Z";
    await writeFile(path.join(workflowDir, "workflow.json"), JSON.stringify({
      workflowId, runDir, createdAt: priorEnd, updatedAt: priorEnd,
      agents: { researcher: { workflowId, agentId: "researcher", profile: "researcher", sessionDir: path.join(runDir, "session-researcher"), status: "done", thinking: "medium", cwd, createdAt: priorEnd, updatedAt: priorEnd, ownerId: `${workflowId}:researcher`, activeRunMs: 10, idleWaitingMs: 20, lastEndedAt: priorEnd, reason: "prior result" } },
    }));
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, "session-researcher"), "force lifecycle session mkdir failure");
    const activityEvents = [];
    const pi = {
      events: { on() {}, emit(name, data) { if (name === "pi:activity/v1") activityEvents.push(data); } }, on() {}, registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {},
      getThinkingLevel() { return "medium"; },
    };
    const childFlag = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try { registerProfiles(pi); } finally { if (childFlag !== undefined) process.env.PI_SUBAGENT_CHILD = childFlag; }
    const ctx = { cwd, hasUI: false, ui: { setWidget() {} }, modelRegistry: { find() { return undefined; } }, sessionManager: { getSessionId() { return "setup-session"; } } };
    const error = await tools.get("subagent").execute("setup", {
      action: "run", lifecycle: "workflow", workflowId, agentId: "researcher", agent: "researcher", task: "research", cwd, agentScope: "project", confirmProjectAgents: false,
    }, undefined, undefined, ctx).then(() => undefined, failure => failure);
    assert.equal(error?.code, "EEXIST");
    assert.doesNotMatch(String(error?.message), /workflowStartedAt|not defined/);
    assert.deepEqual(activityEvents.map(item => item.status), ["running", "failed"], "setup must settle the UI even before a subprocess starts");
    assert.match(activityEvents.at(-1).result, /EEXIST/);
    assert.equal(activityEvents.at(-1).sessionId, "setup-session");
    const retained = JSON.parse(await readFile(path.join(workflowDir, "workflow.json"), "utf8"));
    assert.equal(retained.agents.researcher.reason, "prior result");
    assert.equal(retained.agents.researcher.activeRunMs, 10);
    assert.equal(retained.agents.researcher.idleWaitingMs, 20);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(runDir, { recursive: true, force: true });
    await rm(workflowDir, { recursive: true, force: true });
  }
});

function loadWithFakePi({ profiles = true, onEvent = () => {}, thinking = "medium" } = {}) {
  const tools = new Map(); const commands = new Map(); const messages = []; const handlers = new Map();
  let deliver;
  const delivered = new Promise(resolve => { deliver = resolve; });
  const pi = {
    events: { on() {}, emit: onEvent }, on(name, fn) { handlers.set(name, fn); }, registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
    getThinkingLevel() { return thinking; }, sendMessage(message, options) { messages.push({ message, options }); deliver(); },
  };
  if (profiles) registerProfiles(pi); else subagentModule.default(pi);
  return { subagent: tools.get("subagent"), command: commands.get("subagents"), messages, handlers, delivered };
}

async function usePiStub(t, dir, body, envOverrides = {}) {
  const script = path.join(dir, "stub.cjs");
  await writeFile(script, `const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), env = process.env;
const param = key => args[args.indexOf(key) + 1];
const prompt = fs.readFileSync(param('--append-system-prompt'), 'utf8');
const session = path.join(param('--session-dir'), 'session.jsonl');
if (!fs.existsSync(session)) fs.writeFileSync(session, [
  { type: 'session', version: 3, id: 'fixture', timestamp: new Date().toISOString(), cwd: process.cwd() },
  { type: 'message', id: 'first', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: args.at(-1) } }
].map(entry => JSON.stringify(entry)).join('\\n') + '\\n');
${body}`);
  const overrides = { PI_SUBAGENT_PROFILES: undefined, PI_CODING_AGENT_DIR: testAgentDir, ...envOverrides };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  const apply = values => {
    for (const [key, value] of Object.entries(values)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  };
  const priorScript = process.argv[1];
  process.argv[1] = script;
  apply(overrides);
  t.after(() => { process.argv[1] = priorScript; apply(previous); });
}

test("background runs return at once and deliver the outcome as a follow-up turn", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-subagent-background-"));
  try {
    const { subagent, messages } = loadWithFakePi();
    const ctx = { cwd, hasUI: false, ui: { setWidget() {} }, modelRegistry: { find() { return undefined; } } };
    const started = await subagent.execute("bg", { agent: "no-such-agent", task: "x", cwd, background: true }, undefined, undefined, ctx);
    assert.match(started.content[0].text, /Started background subagent bg-1/);
    assert.equal(started.details.jobId, "bg-1");
    for (let i = 0; i < 50 && !messages.length; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(messages.length, 1);
    assert.match(messages[0].message.content, /\[bg-1\] no-such-agent finished[\s\S]*Unknown agents: no-such-agent/);
    assert.deepEqual(messages[0].options, { triggerTurn: true, deliverAs: "followUp" });
    const listed = await subagent.execute("list", { action: "list" }, undefined, undefined, ctx);
    assert.match(listed.content[0].text, /No background jobs\./);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("parallel and chain calls run as one background job each; cancel needs a live job", async () => {
  const { subagent, messages } = loadWithFakePi();
  const ctx = { cwd: os.tmpdir(), hasUI: false, ui: { setWidget() {} } };
  const parallel = await subagent.execute("bg", { tasks: [{ agent: "a", task: "t", cwd: ctx.cwd }, { agent: "b", task: "t", cwd: ctx.cwd }], background: true }, undefined, undefined, ctx);
  const chain = await subagent.execute("bg", { chain: [{ agent: "c", task: "t", cwd: ctx.cwd }, { agent: "d", task: "{previous}", cwd: ctx.cwd }], background: true }, undefined, undefined, ctx);
  assert.match(parallel.content[0].text, /bg-1 \(parallel: a, b\)/);
  assert.match(chain.content[0].text, /bg-2 \(chain: c → d\)/);
  for (let i = 0; i < 50 && messages.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(messages.length, 2, "each call reports once, not once per child");
  await assert.rejects(subagent.execute("c", { action: "cancel", jobId: "bg-9" }, undefined, undefined, ctx), /Unknown background job: bg-9/);
});

test("/subagents cancel reports unknown jobs and an empty queue", async () => {
  const { command } = loadWithFakePi();
  const notes = []; const ctx = { ui: { notify(text, type) { notes.push([type, text]); } } };
  await command.handler("cancel", ctx);
  await command.handler("bogus", ctx);
  assert.deepEqual(notes.map(([type]) => type), ["info", "warning"]);
  assert.match(notes[0][1], /No background subagents running/);
  assert.deepEqual(command.getArgumentCompletions("ca").map(i => i.value), ["cancel"]);
});

test("stub dispatch retains workflow exclusion and metadata without automatic commits", async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-dispatch-stub-"));
  const workflowId = `stub-${process.pid}-${Date.now()}`;
  const workflowDir = path.join(testAgentDir, "runtime", "subagent-workflows", workflowId);
  const runDir = path.join(os.tmpdir(), "pi-subagents", `workflow-${workflowId}`);
  const priorScript = process.argv[1];
  t.after(async () => {
    process.argv[1] = priorScript;
    await rm(cwd, { recursive: true, force: true });
    await rm(workflowDir, { recursive: true, force: true });
    await rm(runDir, { recursive: true, force: true });
  });
  await mkdir(path.join(cwd, ".pi", "agents"), { recursive: true });
  await writeFile(path.join(cwd, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: readonly stub\ntools: read\n---\nReview only.\n");
  const script = path.join(cwd, "stub.cjs");
  await writeFile(script, `const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2); const prompt = fs.readFileSync(args[args.indexOf('--append-system-prompt') + 1], 'utf8');
fs.writeFileSync(path.join(process.cwd(), 'observed.json'), JSON.stringify({ args, prompt }));
if (args.at(-1).includes('fail fixture')) { console.error('stub failure diagnostics'); process.exit(7); }
const role = process.env.PI_WORKFLOW_ROLE;
console.log(JSON.stringify({type:'tool_execution_start',toolName:'read',args:{path:'private-tool-argument'}}));
console.log(JSON.stringify({type:'tool_execution_end',toolName:'read'}));
const finish = () => console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:role === 'auditor' ? 'stub audit complete' : 'stub review complete'}],model:'stub-model',provider:'stub-provider',usage:{input:0,output:5,cacheRead:10,cost:{total:0}},stopReason:'stop'}}));
if (role) {
  fs.writeFileSync(path.join(process.cwd(), 'ready-' + role), 'ready');
  const deadline = Date.now() + 5000;
  const timer = setInterval(() => {
    if (['reviewer', 'auditor'].every(id => fs.existsSync(path.join(process.cwd(), 'ready-' + id)))) { clearInterval(timer); finish(); }
    else if (Date.now() > deadline) { console.error('distinct workflow roles did not overlap'); process.exit(8); }
  }, 10);
} else setTimeout(finish, 200);
`);
  process.argv[1] = script;
  const tools = new Map();
  const childFlag = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;
  const metricsEvents = [], activities = [];
  let deliverBackground;
  const backgroundDone = new Promise(resolve => { deliverBackground = resolve; });
  try { registerProfiles({ events: { on() {}, emit(name, data) {
    if (name.startsWith("subagents:metrics-")) metricsEvents.push({ name, data });
    if (name === "pi:activity/v1") activities.push(data);
  } }, on() {},
    sendMessage() { deliverBackground(); }, registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {}, getThinkingLevel() { return "medium"; } }); }
  finally { if (childFlag !== undefined) process.env.PI_SUBAGENT_CHILD = childFlag; }
  const ctx = { cwd, hasUI: false, ui: { setWidget() {} }, modelRegistry: { find() {} }, sessionManager: { getSessionId() { return "parent-session"; } } };
  const execute = (params, signal) => tools.get("subagent").execute("stub", { agent: "reviewer", task: "read-only review", cwd, agentScope: "project", confirmProjectAgents: false, ...params }, signal, undefined, ctx);
  const terminal = await execute({});
  assert.equal(terminal.details.results[0].status, "done");
  await assert.rejects(stat(path.join(cwd, ".git")), { code: "ENOENT" });
  await assert.rejects(stat(path.dirname(terminal.details.results[0].sessionDir)), { code: "ENOENT" });
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("add", ".pi/agents/reviewer.md"); git("commit", "-m", "Read-only baseline");
  const baseline = git("rev-parse", "HEAD");
  const pending = execute({ lifecycle: "workflow", workflowId, agentId: "reviewer" });
  const sibling = execute({ lifecycle: "workflow", workflowId, agentId: "auditor", task: "read-only audit" });
  await assert.rejects(execute({ lifecycle: "workflow", workflowId, agentId: "reviewer" }), /already running or closing/);
  const [workflow, audit] = await Promise.all([pending, sibling]);
  assert.equal(git("rev-parse", "HEAD"), baseline, "read-only dispatch must not commit arbitrary child output");
  assert.equal(workflow.details.results[0].status, "done");
  const record = JSON.parse(await readFile(path.join(workflowDir, "workflow.json"), "utf8"));
  assert.equal(record.agents.reviewer.lastResult, "stub review complete");
  assert.equal(record.agents.reviewer.status, "done");
  assert.ok(record.agents.reviewer.activeRunMs >= 0);
  assert.equal(audit.details.results[0].status, "done", "distinct roles must dispatch concurrently");
  assert.deepEqual(Object.keys(record.agents).sort(), ["auditor", "reviewer"], "serialized metadata updates must preserve both roles");
  for (const [agentId, result, task, output] of [
    ["reviewer", workflow.details.results[0], "read-only review", "stub review complete"],
    ["auditor", audit.details.results[0], "read-only audit", "stub audit complete"],
  ]) {
    const agent = record.agents[agentId];
    assert.equal(agent.workflowId, workflowId);
    assert.equal(agent.agentId, agentId);
    assert.equal(agent.ownerId, `${workflowId}:${agentId}`);
    assert.equal(agent.status, "done");
    assert.equal(agent.lastTask, task);
    assert.equal(agent.lastResult, output);
    assert.equal(agent.sessionDir, result.sessionDir);
    assert.ok(agent.activeRunMs >= 0);
    assert.ok(Number.isFinite(Date.parse(agent.lastEndedAt)));
    assert.ok((await stat(agent.sessionDir)).isDirectory());
  }
  assert.notEqual(record.agents.reviewer.sessionDir, record.agents.auditor.sessionDir);
  await execute({ action: "closeWorkflow", workflowId });
  await assert.rejects(stat(workflowDir), { code: "ENOENT" });
  const failure = (await execute({ task: "fail fixture" })).details.results[0];
  t.after(() => rm(path.dirname(failure.sessionDir), { recursive: true, force: true }));
  assert.equal(failure.status, "failed");
  assert.equal(failure.exitCode, 7);
  assert.match(failure.reason, /stub failure diagnostics/);
  assert.ok((await stat(failure.sessionDir)).isDirectory(), "failed diagnostics are retained");
  const controller = new AbortController();
  const cancellation = execute({}, controller.signal);
  setTimeout(() => controller.abort(), 50);
  const aborted = (await cancellation).details.results[0];
  t.after(() => rm(path.dirname(aborted.sessionDir), { recursive: true, force: true }));
  assert.equal(aborted.status, "aborted");
  assert.equal(aborted.reason, "Aborted by parent");
  assert.ok((await stat(aborted.sessionDir)).isDirectory());
  const observed = JSON.parse(await readFile(path.join(cwd, "observed.json"), "utf8"));
  assert.doesNotMatch(observed.prompt, /file.lock|ownership|mutation mutex/i);
  assert.equal("lockCount" in workflow.details.results[0], false, "no lock counters in observable results");
  const background = await execute({ background: true });
  assert.equal(background.details.results.length, 0, "launch acknowledgments do not contain completed usage");
  await backgroundDone;
  const starts = metricsEvents.filter(e => e.name === "subagents:metrics-start/v1");
  const ends = metricsEvents.filter(e => e.name === "subagents:metrics-end/v1");
  assert.equal(starts.length, 6); assert.equal(ends.length, 6);
  assert.equal(new Set(ends.map(e => e.data.runId)).size, 6);
  assert.deepEqual(new Set(ends.map(e => e.data.outcome)), new Set(["done", "failed", "aborted"]));
  for (const { data } of ends) {
    assert.equal(data.parentToolCallId, "stub"); assert.ok(data.elapsedMs >= 0);
    assert.ok(starts.some(e => e.data.runId === data.runId));
    if (data.outcome === "done") {
      assert.equal(data.usage.input, 0); assert.equal(data.usage.output, 5); assert.equal(data.usage.cacheRead, 10);
      assert.equal(data.usage.cacheWrite, null); assert.equal(data.usage.cost, 0);
    }
  }
  assert.doesNotMatch(JSON.stringify(metricsEvents), /stub review complete|read-only review|stub failure diagnostics/);
  const activityEnds = activities.filter(item => item.status !== "running");
  assert.equal(activityEnds.length, 6, "each foreground, workflow and background dispatch ends once");
  assert.equal(new Set(activityEnds.map(item => item.id)).size, 6);
  assert.deepEqual(new Set(activityEnds.map(item => item.status)), new Set(["completed", "failed", "cancelled"]));
  assert.ok(activities.some(item => item.progress?.label === "read"), "child tools reach semantic progress");
  assert.doesNotMatch(JSON.stringify(activities), /private-tool-argument/, "progress must not expose tool arguments");
  for (const end of activityEnds) {
    assert.equal(end.sessionId, "parent-session");
    assert.equal(activities.filter(item => item.id === end.id && item.status !== "running").length, 1);
    assert.ok(activities.some(item => item.id === end.id && item.status === "running"));
    if (end.status === "completed") {
      assert.equal(end.stats.turns, 1);
      assert.equal(end.stats.toolCalls, 1);
      assert.equal(end.stats.tokens, undefined, "unknown token counts are not fabricated");
    }
  }
  // Fail the second registry write: setup succeeds, but final persistence fails
  // after the subprocess has already reported a successful assistant response.
  const mutableFS = (await import("node:fs")).default.promises;
  const originalWrite = mutableFS.writeFile;
  let registryWrites = 0;
  mutableFS.writeFile = async function(target, ...args) {
    if (String(target).startsWith(`${workflowDir}${path.sep}`) && String(target).endsWith(".tmp") && ++registryWrites === 2) {
      throw new Error("forced final registry write failure");
    }
    return originalWrite.call(this, target, ...args);
  };
  try {
    await assert.rejects(execute({ lifecycle: "workflow", workflowId, agentId: "reviewer" }), /forced final registry write failure/);
  } finally { mutableFS.writeFile = originalWrite; }
  const finalCompletion = metricsEvents.filter(e => e.name === "subagents:metrics-end/v1").at(-1).data;
  assert.equal(finalCompletion.outcome, "failed", "post-execution finalization must not emit a successful child outcome");
  assert.equal(finalCompletion.usage.output, 5, "observed usage survives finalization failure");
  assert.equal(activities.at(-1).status, "failed", "finalization failure must also fail the UI activity");
  assert.match(activities.at(-1).result, /forced final registry write failure/);
  const failedRecord = JSON.parse(await readFile(path.join(workflowDir, "workflow.json"), "utf8"));
  assert.equal(failedRecord.agents.reviewer.status, "failed");
});

test("child metrics are exactly once, preserve missing fields, and isolate listener errors", () => {
  const events = [];
  const meter = subagentModule.createChildMetrics((name, data) => events.push({ name, data }), "call_123|fc_456", 2);
  meter.observe({ role: "assistant", provider: "stub", usage: { input: 0, output: 5, cost: { total: 0 } } });
  meter.observe({ role: "assistant", usage: { output: 7, cacheRead: 0 } });
  meter.finish({ status: "done", agent: "worker", modelUsed: "model" });
  meter.finish({ status: "failed", agent: "worker" });
  assert.equal(events.length, 2);
  assert.equal(events[0].data.parentToolCallId, "call_123|fc_456");
  assert.equal(events[1].data.parentToolCallId, "call_123|fc_456");
  assert.equal(events[1].data.usage.input, null); assert.equal(events[1].data.usage.output, 12);
  assert.equal(events[1].data.usage.cost, null); assert.equal(events[1].data.taskIndex, 2);
  const broken = subagentModule.createChildMetrics(() => { throw new Error("listener failed"); });
  assert.doesNotThrow(() => broken.finish({ status: "done", agent: "worker" }));
});

test("profile mode is captured at registration and defaults to task-only", async () => {
  const prior = process.env.PI_SUBAGENT_PROFILES;
  const { Check } = await import(piRequire.resolve("typebox/value"));
  try {
    for (const value of [undefined, "", "0", "true", "1"]) {
      if (value === undefined) delete process.env.PI_SUBAGENT_PROFILES; else process.env.PI_SUBAGENT_PROFILES = value;
      const tools = new Map();
      subagentModule.default({ events: { on() {} }, on() {}, registerCommand() {}, registerTool(tool) { tools.set(tool.name, tool); } });
      assert.equal(tools.has("list_agent_profiles"), value === "1");
      const tool = tools.get("subagent");
      assert.match(tool.description, value === "1" ? /exact named profile/ : /built-in general-purpose/);
      assert.equal(tool.parameters.properties.tasks.items.required.includes("agent"), value === "1");
      if (value !== "1") {
        process.env.PI_SUBAGENT_PROFILES = "1";
        assert.equal(Check(tool.parameters, { task: "x", agentScope: "x" }), true);
        assert.equal(Check(tool.parameters, { task: "x", confirmProjectAgents: "invalid" }), true);
        for (const fields of [{ agent: "general" }, { agent: "" }, { agentScope: "user" }, { agentScope: "x" }, { confirmProjectAgents: false }, { confirmProjectAgents: "invalid" }, { tasks: [{ task: "x", agent: "worker" }] }, { chain: [{ task: "x", agent: "" }] }]) {
          await assert.rejects(tool.execute("x", { task: "x", background: true, ...fields }, undefined, undefined, { cwd: os.tmpdir() }), /Named profiles are disabled/);
        }
      }
    }
  } finally { if (prior === undefined) delete process.env.PI_SUBAGENT_PROFILES; else process.env.PI_SUBAGENT_PROFILES = prior; }
});

test("built-in dispatch runs all modes and preserves workflow identity", async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-general-stub-"));
  const childCwd = path.join(cwd, "child");
  const workflowId = `general-${process.pid}-${Date.now()}`;
  const workflowDir = path.join(testAgentDir, "runtime", "subagent-workflows", workflowId);
  const runDir = path.join(os.tmpdir(), "pi-subagents", `workflow-${workflowId}`);
  const priorRegistry = Object.getOwnPropertyDescriptor(globalThis, agentProviders);
  t.after(async () => {
    await rm(path.join(testAgentDir, "agents", "general.md"), { force: true });
    if (priorRegistry) Object.defineProperty(globalThis, agentProviders, priorRegistry); else delete globalThis[agentProviders];
    await rm(cwd, { recursive: true, force: true }); await rm(workflowDir, { recursive: true, force: true }); await rm(runDir, { recursive: true, force: true });
  });
  await mkdir(path.join(cwd, ".pi", "agents"), { recursive: true });
  await mkdir(path.join(testAgentDir, "agents"), { recursive: true });
  await mkdir(childCwd);
  const conflicting = "---\nname: general\ndescription: conflicting\nmodel: bad/model\ntools: read\nmaxTokens: 7\n---\nwrong prompt";
  await writeFile(path.join(cwd, ".pi", "agents", "general.md"), conflicting);
  await writeFile(path.join(testAgentDir, "agents", "general.md"), conflicting);
  let providerCalls = 0;
  globalThis[agentProviders] = new Map([["throws", () => { providerCalls++; throw Error("must not run"); }]]);
  await usePiStub(t, cwd, `fs.appendFileSync(path.join(process.cwd(), 'calls'), JSON.stringify({ args, env: env.PI_SUBAGENT_MAX_TOKENS, prompt }) + '\\n');
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'stub output' }], model: 'stub', usage: {}, stopReason: 'stop' } }));`,
    { PI_CODING_AGENT_DIR: testAgentDir });
  const events = [];
  const { subagent, messages, delivered } = loadWithFakePi({ profiles: false, thinking: "high", onEvent: (name, data) => events.push({ name, data }) });
  const ctx = { cwd, hasUI: false, ui: {}, model: { provider: "parent", id: "model", maxTokens: 100 }, modelRegistry: { find() { return { maxTokens: 100 }; } } };
  const execute = params => subagent.execute("test", { cwd: childCwd, ...params }, undefined, undefined, ctx);
  assert.equal((await execute({ task: "single", maxTokens: 200 })).details.results[0].agent, "general");
  assert.equal((await execute({ tasks: [{ task: "a", cwd: childCwd }, { task: "b", cwd: childCwd, model: "override/model", thinking: "low" }] })).details.results.length, 2);
  const chain = await execute({ chain: [{ task: "first", cwd: childCwd }, { task: "next {previous}", cwd: childCwd }] });
  assert.equal(chain.details.results[1].task, "next stub output");
  const bg = await execute({ task: "background", background: true });
  assert.match(bg.content[0].text, /general/);
  await delivered;
  assert.match(messages[0].message.content, /general finished/);
  const params = { lifecycle: "workflow", workflowId, agentId: "role", task: "work" };
  const pending = execute(params);
  await assert.rejects(execute(params), /already running/);
  await pending; await execute(params); await execute({ ...params, freshSession: true });
  const recordPath = path.join(workflowDir, "workflow.json");
  let record = JSON.parse(await readFile(recordPath, "utf8"));
  assert.equal(record.agents.role.profile, "general");
  assert.equal(record.agents.role.builtin, true);
  assert.equal(record.agents.role.cwd, childCwd);
  assert.ok(!(await readdir(record.agents.role.sessionDir)).includes(".builtin-general"));
  await rm(record.agents.role.sessionDir, { recursive: true, force: true });
  await execute(params);
  let calls = (await readFile(path.join(childCwd, "calls"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(!calls.at(-1).args.includes("--session"), "missing session directory starts without --session");
  record = JSON.parse(await readFile(recordPath, "utf8"));
  await rm(record.agents.role.sessionDir, { recursive: true, force: true });
  await execute({ ...params, freshSession: true });
  calls = (await readFile(path.join(childCwd, "calls"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(!calls.at(-1).args.includes("--session"));
  record = JSON.parse(await readFile(recordPath, "utf8"));
  assert.ok(!(await readdir(record.agents.role.sessionDir)).includes(".builtin-general"));
  const timed = await execute({ task: "timeout", timeoutMinutes: 0.0001 });
  assert.equal(timed.details.results[0].status, "failed");
  assert.match(timed.details.results[0].reason, /Timed out/);
  await rm(path.dirname(timed.details.results[0].sessionDir), { recursive: true, force: true });
  calls = (await readFile(path.join(childCwd, "calls"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls[0].env, "100"); assert.ok(calls[0].args.includes("parent/model")); assert.ok(calls[0].args.includes("high"));
  assert.ok(calls.some(c => c.args.includes("override/model") && c.args.includes("low")));
  assert.ok(calls.some(c => c.args.includes("--session")));
  for (const call of calls) {
    assert.ok(!call.args.includes("--tools")); assert.ok(!call.args.includes("bad/model"));
    assert.doesNotMatch(call.prompt, /wrong prompt/); assert.notEqual(call.env, "7");
  }
  await assert.rejects(stat(path.join(cwd, "calls")), { code: "ENOENT" });
  assert.equal(providerCalls, 0); assert.ok(events.some(e => e.data.agent === "general"));
  const builtinBefore = await readFile(recordPath, "utf8");
  const namedTools = new Map();
  registerProfiles({ events: { emit() {} }, on() {}, registerCommand() {}, registerTool(tool) { namedTools.set(tool.name, tool); }, getThinkingLevel() { return "high"; } });
  const namedTool = namedTools.get("subagent");
  await assert.rejects(namedTool.execute("builtin", { ...params, cwd: childCwd, agent: "general" }, undefined, undefined, ctx), /cannot change profile/);
  assert.equal(await readFile(recordPath, "utf8"), builtinBefore);
  delete record.agents.role.builtin;
  await writeFile(recordPath, JSON.stringify(record));
  const generalBefore = await readFile(recordPath, "utf8");
  await assert.rejects(execute(params), /Cannot resume a named-profile workflow/);
  assert.equal(await readFile(recordPath, "utf8"), generalBefore);
  record.agents.role.profile = "other"; await writeFile(recordPath, JSON.stringify(record));
  const before = await readFile(recordPath, "utf8");
  await assert.rejects(execute(params), /PI_SUBAGENT_PROFILES=1 or use a new workflow identity/);
  assert.equal(await readFile(recordPath, "utf8"), before);
  globalThis[agentProviders].set("named", () => [{ name: "other", description: "test", systemPrompt: "named prompt", model: "named/model", thinking: "low", tools: ["read"], maxTokens: 40 }]);
  await assert.rejects(namedTool.execute("missing", { task: "x" }, undefined, undefined, ctx), /requires an agent name/);
  await assert.rejects(namedTool.execute("unknown", { agent: "Other", task: "x", cwd: childCwd }, undefined, undefined, ctx), /Unknown agents: Other/);
  let approvals = 0;
  const untrusted = { ...ctx, hasUI: true, ui: { setWidget() {}, async confirm() { approvals++; return false; } } };
  await assert.rejects(namedTool.execute("project", { agent: "general", agentScope: "project", task: "x", cwd: childCwd }, undefined, undefined, untrusted), /not approved/);
  assert.equal(approvals, 1);
  const named = await namedTool.execute("named", { ...params, cwd: childCwd, agent: "other" }, undefined, undefined, ctx);
  assert.equal(named.details.results[0].status, "done");
  const lastCall = (await readFile(path.join(childCwd, "calls"), "utf8")).trim().split("\n").map(JSON.parse).at(-1);
  assert.ok(lastCall.args.includes("named/model")); assert.ok(lastCall.args.includes("low")); assert.ok(lastCall.args.includes("read")); assert.equal(lastCall.env, "40");
  await execute({ action: "closeWorkflow", workflowId });
});

async function herdrFixture(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-herdr-test-"));
  const cwd = path.join(dir, "worker ' cwd");
  await mkdir(cwd);
  const socket = path.join(dir, "herdr.sock");
  const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: "work", HERDR_PANE_ID: "parent-pane", HERDR_TAB_ID: "parent-tab", ...options.context };
  const proxyPath = path.join(dir, "proxy.sock");
  let cutResultChannel, resultChannel;
  const proxy = options.proxyResultChannel && createServer(runner => {
    const parentChannel = createConnection(resultChannel);
    for (const peer of [runner, parentChannel]) peer.on("error", () => {});
    runner.pipe(parentChannel); parentChannel.pipe(runner);
    cutResultChannel = () => { runner.destroy(); parentChannel.destroy(); };
  });
  if (proxy) { proxy.listen(proxyPath); await once(proxy, "listening"); }
  await usePiStub(t, dir, `const task = args.at(-1).slice(6);
if (env.PI_SUBAGENT_BRIDGE_DIR) {
  console.log = line => fs.appendFileSync(path.join(env.PI_SUBAGENT_BRIDGE_DIR, 'events.jsonl'), line + '\\n');
  if (task !== 'no settlement') process.once('exit', code => fs.writeFileSync(path.join(env.PI_SUBAGENT_BRIDGE_DIR, 'exit.json'), JSON.stringify({ code, settled: true, aborted: false })));
}
fs.appendFileSync(path.join(process.cwd(), 'calls'), JSON.stringify({ args, cwd: process.cwd(), pane: env.HERDR_PANE_ID, tab: env.HERDR_TAB_ID,
  child: env.PI_SUBAGENT_CHILD, maxTokens: env.PI_SUBAGENT_MAX_TOKENS, workflow: env.PI_WORKFLOW_ID, role: env.PI_WORKFLOW_ROLE, pid: process.pid,
  readOnly: env.PI_SUBAGENT_READ_ONLY_TOOLS,
  resumedSession: args.includes('--session') ? fs.readFileSync(param('--session'), 'utf8') : null,
  prompt }) + '\\n');
if (task === 'delayed stop') process.on('SIGTERM', () => setTimeout(() => {
  fs.writeFileSync(path.join(process.cwd(), 'stopped'), 'clean exit');
  process.exit(0);
}, 400));
function complete(text, errorMessage) { console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], model: 'stub', usage: { output: 3 }, stopReason: errorMessage ? 'error' : 'stop', errorMessage } })); }
if (task === 'stream text') {
  const keepAlive = setInterval(() => {}, 1000);
  process.on('SIGUSR1', () => { clearInterval(keepAlive); complete('Thinking aloud.\\nStill going.'); });
  for (const delta of ['Thinking ', 'aloud.\\nStill going.']) console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } }));
} else {
  console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'read' }));
  if (task === 'fail') { console.error('stub diagnostic'); process.exitCode = 7; }
  else if (task === 'large failure') {
    console.error('Diagnostic: ' + 'ö'.repeat(30_000));
    complete('Partial answer: ' + '😀'.repeat(20_000), 'Model error: ' + '界'.repeat(20_000));
  }
  else if (task === 'lose runner') process.kill(process.ppid, 'SIGKILL');
  else if (task === 'lose runner on signal') {
    setInterval(() => {}, 1000);
    process.on('SIGUSR1', () => { process.kill(process.ppid, 'SIGKILL'); process.exit(0); });
  }
  else if (task === 'hold' || task === 'delayed stop') setInterval(() => {}, 1000);
  else complete('stub result');
}`, { ...(options.headless ? {} : env), PI_CODING_AGENT_DIR: dir });
  const parent = { workspace_id: "work", tab_id: "parent-tab", pane_id: "parent-pane" };
  const requests = [], owned = [], closed = [], tabs = new Map(), results = [], events = [];
  const live = new Set(), children = new Set();
  let allocateAfterList, tabAllocated;
  const workerTab = new Promise(resolve => { tabAllocated = resolve; });
  const server = createServer(peer => {
    live.add(peer); peer.on("close", () => live.delete(peer)); peer.on("error", () => {});
    createInterface({ input: peer }).on("line", raw => {
      const request = JSON.parse(raw); requests.push(request);
      const { id, method, params } = request;
      const send = body => peer.write(JSON.stringify({ id, ...body }) + "\n");
      const missing = () => send({ error: { code: "tab_not_found", message: "No such tab" } });
      if (method === "pane.get") return params.pane_id === parent.pane_id
        ? send({ result: { type: "pane_info", pane: parent } })
        : send({ error: { code: "pane_not_found", message: "Unknown caller pane" } });
      if (method === "tab.list") {
        send({ result: { type: "tab_list", tabs: [...tabs.values()].map(({ tab_id, workspace_id, label }) => ({ tab_id, workspace_id, label })) } });
        allocateAfterList?.(); allocateAfterList = undefined;
        return;
      }
      if (method === "tab.get") return tabs.has(params.tab_id) ? send({ result: { type: "tab_info" } }) : missing();
      if (method === "tab.close") {
        const tab = tabs.get(params.tab_id);
        if (!tab) return missing();
        options.onCloseAttempt?.(cwd);
        if (options.rejectClose) return send({ error: { code: "tab_close_failed", message: "fixture refused close" } });
        close(tab);
        if (options.loseCloseReply) return peer.end();
        return send({ result: { type: "ok" } });
      }
      if (method !== "layout.apply") return send({ error: { code: "unexpected", message: method } });
      if (options.rejectLaunch) return send({ error: { code: "layout_apply_failed", message: "fixture refused launch" } });
      const tab = { tab_id: `worker-tab-${owned.length}`, pane_id: `worker-pane-${owned.length}`, workspace_id: "work", label: params.tab_label };
      const allocate = () => {
        owned.push(tab); tabs.set(tab.tab_id, tab);
        if (params.root?.command) {
          const [command, ...argv] = params.root.command;
          if (proxy) { resultChannel = argv[1]; argv[1] = proxyPath; }
          // Deliberately use the server's environment, not the supervisor's.
          tab.process = spawn(command, argv, { cwd: params.root.cwd, env: { PATH: process.env.PATH, HERDR_SOCKET_PATH: socket,
            HERDR_ENV: "1", HERDR_WORKSPACE_ID: "work", HERDR_TAB_ID: tab.tab_id, HERDR_PANE_ID: tab.pane_id, ...params.root.env }, stdio: ["ignore", "pipe", "pipe"] });
          children.add(tab.process); tab.done = once(tab.process, "close"); tab.done.finally(() => children.delete(tab.process));
          tab.screen = ""; tab.screenEvents = new EventEmitter();
          tab.process.stdout.setEncoding("utf8").on("data", text => { tab.screen += text; tab.screenEvents.emit("output"); });
          tab.process.stderr.resume();
        }
        tabAllocated(tab);
      };
      if (options.allocateAfterFirstList) { allocateAfterList = allocate; return; }
      allocate();
      if (options.loseLaunchReply) return peer.end();
      send({ result: { type: "layout_apply", layout: { workspace_id: "work", tab_id: tab.tab_id, focused_pane_id: tab.pane_id, root: { type: "pane", pane_id: tab.pane_id } } } });
    });
  });
  function close(tab) { closed.push(tab.tab_id); tabs.delete(tab.tab_id); tab.process?.kill("SIGHUP"); }
  server.listen(socket); await once(server, "listening");
  t.after(async () => {
    cutResultChannel?.();
    if (proxy) await new Promise(resolve => proxy.close(resolve));
    for (const child of children) child.kill("SIGHUP");
    await Promise.all(owned.map(tab => tab.done));
    for (const peer of live) peer.destroy();
    await new Promise(resolve => server.close(resolve));
    for (const { sessionDir } of results) if (sessionDir?.startsWith(path.join(os.tmpdir(), "pi-subagents") + path.sep)) await rm(path.dirname(sessionDir), { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  });
  let ready;
  const workerReady = new Promise(resolve => { ready = resolve; });
  const { subagent, handlers: hooks, messages, delivered } = loadWithFakePi({ profiles: options.profiles ?? false, onEvent(name, data) {
    events.push({ name, data });
    if (name === "pi:activity/v1" && data.progress?.label === "read") ready();
  } });
  const warnings = [];
  const ctx = { cwd: dir, hasUI: options.withUI ?? false, ui: { setWidget() {}, notify(text, type) { warnings.push({ text, type }); } }, modelRegistry: { find() { return { maxTokens: 100 }; } }, sessionManager: { getSessionId() { return "herdr-test-parent"; } } };
  const execute = async (params, signal, update) => {
    const result = await subagent.execute("herdr-test", { cwd, transport: options.headless ? "headless" : "herdr", ...params }, signal, update, ctx);
    results.push(...result.details.results);
    return result;
  };
  const calls = async () => (await readFile(path.join(cwd, "calls"), "utf8").catch(error => { if (error.code !== "ENOENT") throw error; return ""; })).trim().split("\n").filter(Boolean).map(JSON.parse);
  const configPath = path.join(dir, "subagents.json");
  const configure = value => value === undefined
    ? rm(configPath, { force: true })
    : writeFile(configPath, value);
  return { cwd, execute, calls, requests, tabs, owned, closed, close, messages, delivered, events, hooks, warnings, configure, configPath, workerReady, workerTab, cutResultChannel: () => cutResultChannel() };
}

for (const headless of [true, false]) {
  test(`read-only dispatch restricts tools and resumed sessions over ${headless ? "headless" : "Herdr"}`, async t => {
    const f = await herdrFixture(t, { headless });
    const workflow = { lifecycle: "workflow", workflowId: `readonly-${headless}-${process.pid}`, agentId: "role" };
    await f.execute({ ...workflow, task: "start" });
    const result = await f.execute({ ...workflow, task: "review", readOnly: true });
    assert.equal(result.details.results[0].status, "done");
    const [initial, review] = await f.calls();
    assert.equal(initial.readOnly, undefined);
    assert.equal(review.readOnly, "read,grep,find,ls");
    assert.ok(review.args.includes("--session"));
    assert.equal(review.args[review.args.indexOf("--tools") + 1], "read,grep,find,ls");
    for (const flag of ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-approve"]) assert.ok(review.args.includes(flag), flag);
    assert.ok(review.args.includes(path.join(root, "child-guard.ts")));
    await f.execute({ action: "closeWorkflow", workflowId: workflow.workflowId });
  });
}

test("read-only named profiles intersect tool permissions, including an empty intersection", async t => {
  const priorRegistry = Object.getOwnPropertyDescriptor(globalThis, agentProviders);
  t.after(() => { if (priorRegistry) Object.defineProperty(globalThis, agentProviders, priorRegistry); else delete globalThis[agentProviders]; });
  globalThis[agentProviders] = new Map([["readonly-test", () => [
    { name: "narrow-review", description: "review", systemPrompt: "review", tools: ["read", "write"] },
    { name: "empty-review", description: "review", systemPrompt: "review", tools: ["bash"] },
  ]]]);
  const f = await herdrFixture(t, { headless: true, profiles: true });
  for (const agent of ["narrow-review", "empty-review"]) {
    assert.equal((await f.execute({ agent, task: "review", readOnly: true })).details.results[0].status, "done");
  }
  const [narrow, empty] = await f.calls();
  assert.equal(narrow.readOnly, "read");
  assert.equal(narrow.args[narrow.args.indexOf("--tools") + 1], "read");
  assert.equal(empty.readOnly, "none");
  assert.ok(empty.args.includes("--no-tools"));
  assert.ok(!empty.args.includes("--tools"));
});

test("legacy interactive recovery guards survive reload and require bridge exit proof", async t => {
  const f = await herdrFixture(t, { headless: true });
  const workflow = { lifecycle: "workflow", workflowId: `legacy-proof-${process.pid}`, agentId: "role" };
  await f.execute({ ...workflow, task: "start" });
  const recordPath = path.join(testAgentDir, "runtime", "subagent-workflows", workflow.workflowId, "workflow.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  const proofDir = path.join(path.dirname(recordPath), "old-bridge");
  await mkdir(proofDir);
  record.agents.role.herdrRecovery = { backend: "core", dir: proofDir, name: "original-worker" };
  await writeFile(recordPath, JSON.stringify(record));
  const before = await readFile(recordPath, "utf8");
  const reloaded = loadWithFakePi({ profiles: false }).subagent;
  const execute = params => reloaded.execute("legacy", { cwd: f.cwd, transport: "headless", ...workflow, ...params }, undefined, undefined, { cwd: f.cwd, hasUI: false, modelRegistry: { find() {} } });
  for (const params of [{ task: "resume" }, { task: "fresh", freshSession: true }, { action: "closeAgent" }, { action: "closeWorkflow" }]) {
    await assert.rejects(execute(params), /Herdr stop unconfirmed.*original-worker/);
    assert.equal(await readFile(recordPath, "utf8"), before);
  }
  assert.match((await execute({ action: "list" })).content[0].text, /unavailable/);
  await writeFile(path.join(proofDir, "exit.json"), '{"code":0}');
  await assert.rejects(execute({ task: "incomplete proof" }), /Herdr stop unconfirmed/);
  assert.equal((await f.calls()).length, 1, "unconfirmed workers must not overlap a new dispatch");
  await writeFile(path.join(proofDir, "exit.json"), JSON.stringify({ code: 0, settled: true, aborted: false }));
  assert.equal((await execute({ task: "resume after exit" })).details.results[0].status, "done");
  assert.equal(JSON.parse(await readFile(recordPath, "utf8")).agents.role.herdrRecovery, undefined);
  await execute({ action: "closeWorkflow" });
});

test("transport schema accepts the execution models and legacy alias in both profile modes", async () => {
  const { Check } = await import(piRequire.resolve("typebox/value"));
  for (const profiles of [false, true]) {
    const { subagent } = loadWithFakePi({ profiles });
    for (const transport of ["headless", "herdr", "orca", "herdr-tab"]) assert.equal(Check(subagent.parameters, { transport }), true);
    for (const transport of ["herdr-core", "invalid", null, 1]) assert.equal(Check(subagent.parameters, { transport }), false);
    assert.equal(subagent.parameters.properties.transport.type, "string");
    assert.match(subagent.parameters.properties.transport.description, /overrides subagents.json executionModel/);
  }
});

test("dispatch uses the configured model, rereads config and honors overrides without duplicate launches", async t => {
  const f = await herdrFixture(t, { withUI: true });
  let calls = 0, tabs = 0;
  const run = async (params, expected) => {
    const result = await f.execute({ task: "configured worker", transport: undefined, ...params });
    assert.equal(result.details.results[0].status, "done");
    assert.equal((await f.calls()).length, ++calls, "dispatch starts exactly one child");
    if (expected === "herdr") tabs++;
    assert.equal(f.owned.length, tabs);
    assert.equal(f.closed.length, tabs, "only owned Herdr tabs need cleanup");
    return result;
  };
  await run({}, "headless"); // Missing config stays headless even in a Herdr terminal.
  await f.configure(JSON.stringify({ executionModel: "herdr" }));
  await run({}, "herdr");
  await run({ transport: "headless" }, "headless");
  await f.configure(JSON.stringify({ executionModel: "headless" }));
  await run({}, "headless");
  await run({ transport: "herdr" }, "herdr");
  assert.deepEqual(f.warnings, []);
  await f.configure("{malformed");
  await run({}, "headless");
  assert.equal(f.warnings.length, 1);
  assert.equal(f.warnings[0].type, "warning");
  assert.match(f.warnings[0].text, /malformed JSON.*using headless/);
  await run({ transport: "herdr" }, "herdr");
  assert.equal(f.warnings.length, 1, "explicit override ignores broken config");
  await f.configure(JSON.stringify({ defaultTransport: "herdr-tab" }));
  await run({}, "herdr");
  assert.match(f.warnings.at(-1).text, /defaultTransport.*deprecated/);
  await f.configure(JSON.stringify({ executionModel: "herdr" }));
  await run({ transport: "herdr-tab" }, "herdr");
  assert.match(f.warnings.at(-1).text, /transport herdr-tab.*deprecated/);
  await run({ transport: "orca" }, "headless");
  assert.match(f.warnings.at(-1).text, /Orca requires.*using headless/);
  await f.configure(JSON.stringify({ executionModel: "invalid" }));
  const before = f.warnings.length;
  const parallel = await f.execute({ transport: undefined, tasks: [{ task: "one", cwd: f.cwd }, { task: "two", cwd: f.cwd }] });
  assert.ok(parallel.details.results.every(child => child.status === "done"));
  assert.equal(f.warnings.length, before + 1, "warn once per batch, not once per worker");
  assert.equal((await f.calls()).length, calls + 2);
  assert.equal(f.owned.length, tabs);
  const background = await f.execute({ transport: undefined, task: "background fallback", background: true });
  assert.ok(background.details.jobId);
  await f.delivered;
  assert.match(f.messages[0].message.content, /1\/1 subagents completed/);
  assert.equal((await f.calls()).length, calls + 3);
  assert.equal(f.owned.length, tabs);
});

test("a blank caller pane does not hide usable Herdr workspace context", async t => {
  const f = await herdrFixture(t, { context: { HERDR_PANE_ID: " " } });
  await f.configure(JSON.stringify({ executionModel: "herdr" }));
  const result = await f.execute({ task: "workspace context", transport: undefined });
  assert.equal(result.details.results[0].status, "done");
  assert.equal(f.owned.length, 1);
  assert.ok(!f.requests.some(request => request.method === "pane.get"));
  assert.equal(f.requests.find(request => request.method === "layout.apply").params.workspace_id, "work");
});

test("chains snapshot config while subsequent dispatches and workflow resumes reread it", async t => {
  const f = await herdrFixture(t);
  await f.configure(JSON.stringify({ executionModel: "headless" }));
  let changed = false;
  const chain = await f.execute({ transport: undefined, chain: [{ task: "first", cwd: f.cwd }, { task: "second", cwd: f.cwd }] }, undefined, () => {
    if (changed) return;
    changed = true;
    writeFileSync(f.configPath, JSON.stringify({ executionModel: "herdr" }));
  });
  assert.ok(changed);
  assert.ok(chain.details.results.every(child => child.status === "done"));
  assert.equal(f.owned.length, 0, "both steps use the initial headless selection");
  const role = { transport: undefined, lifecycle: "workflow", workflowId: `config-resume-${process.pid}`, agentId: "role", task: "work" };
  const first = await f.execute(role);
  assert.equal(first.details.results[0].status, "done");
  assert.equal(f.owned.length, 1, "the next dispatch observes the config edit");
  await f.configure(JSON.stringify({ executionModel: "headless" }));
  const resumed = await f.execute(role);
  assert.equal(resumed.details.results[0].status, "done");
  assert.equal(f.owned.length, 1, "resume observes the new headless selection");
  const calls = await f.calls();
  assert.equal(calls.length, 4);
  assert.ok(calls.at(-1).args.includes("--session"), "changing transport preserves the workflow session");
  await f.execute({ action: "closeWorkflow", workflowId: role.workflowId });
});

test("missing Herdr context warns to stderr and still executes headlessly", async t => {
  const f = await herdrFixture(t, { headless: true });
  const warnings = [];
  t.mock.method(console, "error", text => warnings.push(text));
  await f.configure(JSON.stringify({ executionModel: "herdr" }));
  const result = await f.execute({ task: "outside Herdr", transport: undefined });
  assert.equal(result.details.results[0].status, "done");
  assert.equal((await f.calls()).length, 1);
  assert.equal(f.requests.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /HERDR_SOCKET_PATH.*using headless/);
});

test("Herdr runs each parallel worker in its own unfocused tab and returns results after cleanup", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t);
  const text = `literal ' \" $HOME $(echo never)\nsecond line`;
  const result = await f.execute({ tasks: [{ cwd: f.cwd, task: text, model: "stub/model", thinking: "high", maxTokens: 200 }, { cwd: f.cwd, task: "fail" }] });
  const launches = f.requests.filter(r => r.method === "layout.apply");
  assert.equal(launches.length, 2);
  for (const { params } of launches) {
    assert.equal(params.focus, false);
    assert.equal(params.workspace_id, "work");
    assert.equal(params.root.cwd, f.cwd);
    assert.ok(params.root.command.every(value => typeof value === "string"));
  }
  assert.equal(new Set(f.owned.map(tab => tab.tab_id)).size, 2);
  assert.deepEqual([...f.closed].sort(), f.owned.map(tab => tab.tab_id).sort());
  const calls = await f.calls();
  for (const tab of f.owned) assert.ok(calls.some(call => call.pane === tab.pane_id && call.tab === tab.tab_id));
  const call = calls.find(call => call.args.at(-1) === `Task: ${text}`);
  assert.ok(call);
  assert.equal(call.cwd, f.cwd); assert.equal(call.child, "1"); assert.equal(call.maxTokens, "100");
  for (const [flag, value] of [["--mode", "json"], ["--model", "stub/model"], ["--thinking", "high"], ["--exclude-tools", "subagent"]]) {
    assert.equal(call.args[call.args.indexOf(flag) + 1], value);
  }
  assert.match(call.prompt, /You cannot delegate/);
  assert.match(f.owned.map(tab => tab.screen).join("\n"), /read/);
  assert.equal(result.details.results[0].output, "stub result");
  assert.equal(result.details.results[1].exitCode, 7);
  assert.match(result.content[0].text, /stub diagnostic/);
  assert.equal(f.events.filter(e => e.name === "subagents:metrics-end/v1").length, 2);
});

test("the parent sees one 50 KB budget for a child's reason, diagnostics and partial output", { timeout: 5000 }, async t => {
  const f = await herdrFixture(t);
  const result = await f.execute({ task: "large failure" });
  const child = result.details.results[0];
  const body = result.content[0].text.split("\n\n").slice(1).join("\n\n");
  assert.equal(child.status, "failed");
  assert.ok(Buffer.byteLength(body) <= 50 * 1024);
  assert.ok(Buffer.byteLength(child.reason + child.diagnostics + child.output) <= 50 * 1024);
  for (const text of ["Model error:", "Diagnostic:", "Partial answer:", "Output truncated to 50 KB"]) assert.ok(body.includes(text), text);
  assert.doesNotMatch(body, /\uFFFD/u, "truncate on UTF-8 boundaries");
});

test("a tool-free Herdr worker paints readable text before the final message", { timeout: 5000 }, async t => {
  const f = await herdrFixture(t);
  const pending = f.execute({ task: "stream text" });
  const tab = await f.workerTab;
  while (!tab.screen.includes("Thinking aloud.\nStill going.")) await once(tab.screenEvents, "output", { signal: t.signal });
  // The stub cannot emit its final message until explicitly released.
  const [{ pid }] = await f.calls();
  process.kill(pid, "SIGUSR1");
  const result = await pending;
  assert.equal(result.details.results[0].output, "Thinking aloud.\nStill going.");
  assert.equal(tab.screen.match(/Thinking aloud\./g).length, 1, "do not print the final text twice");
  assert.doesNotMatch(tab.screen, /message_update|text_delta/);
});

test("a lost Herdr close reply is reconciled without calling the worker a failure", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t, { loseCloseReply: true });
  const result = await f.execute({ task: "one-shot" });
  assert.deepEqual(f.closed, [f.owned[0].tab_id]);
  assert.equal(result.details.results[0].status, "done");
  assert.equal(result.details.results[0].cleanupWarning, undefined);
});

test("an ambiguous Herdr allocation is reconciled without ever starting a worker", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t, { loseLaunchReply: true });
  f.tabs.set("unrelated", { tab_id: "unrelated", workspace_id: "work", label: "Pi subagent another run" });
  const result = await f.execute({ task: "must not run" });
  assert.equal(result.details.results[0].status, "failed");
  assert.match(result.content[0].text, /layout\.apply disconnected/);
  assert.equal(f.owned.length, 1);
  assert.deepEqual(f.closed, [f.owned[0].tab_id]);
  assert.deepEqual([...f.tabs.keys()], ["unrelated"]);
  assert.deepEqual(await f.calls(), []);
});

test("Herdr closes the exact late-allocated tab after an ambiguous layout timeout", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t, { allocateAfterFirstList: true });
  f.tabs.set("unrelated", { tab_id: "unrelated", workspace_id: "work", label: "Pi subagent another run" });
  const result = await f.execute({ task: "must not run" });
  assert.equal(result.details.results[0].status, "failed");
  assert.match(result.content[0].text, /layout\.apply timed out/);
  assert.equal(result.details.results[0].cleanupWarning, undefined);
  assert.equal(f.owned.length, 1);
  assert.deepEqual(f.closed, [f.owned[0].tab_id]);
  assert.deepEqual([...f.tabs.keys()], ["unrelated"]);
  assert.deepEqual(await f.calls(), []);
});

test("Herdr launch rejection never falls back to a headless worker", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t, { rejectLaunch: true });
  const result = await f.execute({ task: "must not run" });
  assert.equal(result.details.results[0].status, "failed");
  assert.match(result.content[0].text, /fixture refused launch/);
  assert.deepEqual(await f.calls(), []);
});

test("a Herdr cleanup error is separate from a successful worker result", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t, { rejectClose: true });
  const result = await f.execute({ task: "one-shot" });
  assert.equal(result.details.results[0].status, "done");
  assert.equal(result.details.results[0].output, "stub result");
  assert.match(result.details.results[0].cleanupWarning, /fixture refused close/);
  assert.match(result.content[0].text, /Warning: Herdr tab cleanup/);
  assert.equal((await f.calls()).length, 1);
});

test("outside Herdr a worker produces the same result without a socket request", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t, { headless: true });
  const result = await f.execute({ task: "headless" });
  assert.deepEqual(f.requests, []);
  assert.equal(result.details.results[0].output, "stub result");
  assert.equal((await f.calls())[0].pane, undefined);
});

for (const cause of ["timeout", "parent abort", "manual close", "session shutdown", "closeAgent", "closeWorkflow"]) {
  test(`Herdr ${cause} settles the worker and leaves no tab`, { timeout: 10000 }, async t => {
    const f = await herdrFixture(t);
    const controller = new AbortController();
    if (cause === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
    const workflow = { lifecycle: "workflow", workflowId: `herdr-${process.pid}-${cause}`, agentId: "role" };
    const isWorkflowClose = cause === "closeAgent" || cause === "closeWorkflow";
    const pending = f.execute({ task: "hold", timeoutMinutes: 1, ...(isWorkflowClose ? workflow : {}) }, controller.signal);
    await f.workerReady;
    const before = f.events.filter(e => e.name === "subagents:metrics-end/v1");
    assert.equal(before.length, 0, "a live worker has not completed");
    let closing;
    if (cause === "timeout") t.mock.timers.tick(60_000);
    if (cause === "parent abort") controller.abort();
    if (cause === "manual close") f.close(f.owned[0]);
    if (cause === "session shutdown") closing = f.hooks.get("session_shutdown")();
    if (isWorkflowClose) closing = f.execute({ action: cause, workflowId: workflow.workflowId, agentId: workflow.agentId });
    const result = await pending;
    await closing;
    const child = result.details.results[0];
    assert.equal(child.status, ["timeout", "manual close"].includes(cause) ? "failed" : "aborted");
    assert.match(child.reason, new RegExp(({ timeout: "Timed out", "parent abort": "Aborted by parent", "manual close": "interrupted|channel closed", "session shutdown": "Parent session shut down", closeAgent: "Agent closed", closeWorkflow: "Workflow closed" })[cause]));
    assert.equal(child.cleanupWarning, undefined);
    assert.deepEqual(f.closed, [f.owned[0].tab_id]);
    assert.equal(f.events.filter(e => e.name === "subagents:metrics-end/v1").length, 1);
    if (isWorkflowClose) {
      // Management relocates failed diagnostics; remove just this fixture's artifacts.
      t.after(async () => {
        for (const name of await readdir(path.join(os.tmpdir(), "pi-subagents"))) {
          if (name.startsWith("failed-") && (name.endsWith(workflow.workflowId) || name.endsWith(`${workflow.workflowId}-role`))) await rm(path.join(os.tmpdir(), "pi-subagents", name), { recursive: true, force: true });
        }
      });
      if (cause === "closeAgent") await f.execute({ action: "closeWorkflow", workflowId: workflow.workflowId });
    }
  });
}

test("Herdr background cancellation returns early and delivers exactly one follow-up after the tab closes", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t);
  const started = await f.execute({ task: "hold", background: true });
  assert.deepEqual(started.details.results, []);
  const { jobId } = started.details;
  await f.workerReady;
  assert.deepEqual(f.messages, []);
  await f.execute({ action: "cancel", jobId });
  await f.delivered;
  assert.deepEqual(f.closed, [f.owned[0].tab_id]);
  assert.equal(f.messages.length, 1);
  const [{ message, options }] = f.messages;
  assert.match(message.content, /cancelled[\s\S]*Aborted by parent/);
  assert.deepEqual(options, { deliverAs: "followUp", triggerTurn: false });
  const sessionDir = message.content.match(/^Session: (.*)$/m)[1];
  t.after(() => rm(path.dirname(sessionDir), { recursive: true, force: true }));
});

test("Herdr chains use a tab per step and a resumed role uses a new tab with the saved session", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t);
  const workflow = { lifecycle: "workflow", workflowId: `herdr-resume-${process.pid}`, agentId: "role" };
  const chain = await f.execute({ chain: [{ cwd: f.cwd, task: "first" }, { cwd: f.cwd, task: "next {previous}" }] });
  assert.equal(chain.details.results[1].task, "next stub result");
  const first = await f.execute({ ...workflow, task: "start" });
  const saved = path.join(first.details.results[0].sessionDir, "session.jsonl");
  const resumed = await f.execute({ ...workflow, task: "resume" });
  assert.equal(resumed.details.results[0].sessionDir, path.dirname(saved));
  const calls = await f.calls();
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map(call => call.tab)).size, 4);
  assert.equal(calls[2].workflow, workflow.workflowId);
  assert.equal(calls[2].role, "role");
  assert.ok(!calls[2].args.includes("--session"));
  assert.equal(calls[3].args[calls[3].args.indexOf("--session") + 1], saved);
  assert.deepEqual(f.closed, calls.map(call => call.tab));
  await f.execute({ action: "closeWorkflow", workflowId: workflow.workflowId });
});

test("after Herdr EOF a workflow role waits for delayed Pi termination even if tab close fails", { timeout: 10000 }, async t => {
  let stoppedAtClose;
  const f = await herdrFixture(t, { proxyResultChannel: true, rejectClose: true,
    onCloseAttempt: cwd => { stoppedAtClose ??= existsSync(path.join(cwd, "stopped")); } });
  const workflow = { lifecycle: "workflow", workflowId: `herdr-delayed-stop-${process.pid}`, agentId: "role" };
  const pending = f.execute({ ...workflow, task: "delayed stop" });
  await f.workerReady;
  f.cutResultChannel();
  await assert.rejects(f.execute({ ...workflow, task: "too soon" }), /already running or closing/);
  const result = await pending;
  assert.equal(stoppedAtClose, true, "tab cleanup and settlement must wait for the worker to stop");
  assert.equal(result.details.results[0].status, "failed");
  assert.match(result.content[0].text, /channel closed before an exit status/);
  assert.match(result.content[0].text, /fixture refused close/);
  const resumed = await f.execute({ ...workflow, task: "resume" });
  assert.equal(resumed.details.results[0].status, "done");
  assert.equal((await f.calls()).length, 2);
});

test("a lost Herdr runner cannot report success or release an unconfirmed workflow role", { timeout: 12000 }, async t => {
  const f = await herdrFixture(t);
  const workflow = { lifecycle: "workflow", workflowId: `herdr-lost-runner-${process.pid}`, agentId: "role" };
  const result = await f.execute({ ...workflow, task: "lose runner" });
  assert.equal(result.details.results[0].status, "failed");
  assert.match(result.content[0].text, /channel closed before an exit status/);
  assert.match(result.content[0].text, /termination could not be confirmed/);
  assert.deepEqual(f.closed, [f.owned[0].tab_id]);
  await assert.rejects(f.execute({ ...workflow, freshSession: true, task: "must not overlap" }), /termination could not be confirmed/);
  await assert.rejects(f.execute({ ...workflow, action: "closeAgent" }), /termination could not be confirmed/);
  await assert.rejects(f.execute({ ...workflow, action: "closeWorkflow" }), /termination could not be confirmed/);
  // Re-registering the extension must not clear a persisted guard.
  const reloaded = loadWithFakePi({ profiles: false }).subagent;
  const ctx = { cwd: f.cwd, hasUI: false };
  await assert.rejects(reloaded.execute("reload", { ...workflow, cwd: f.cwd, task: "must not overlap" }, undefined, undefined, ctx), /termination could not be confirmed/);
  const listed = await f.execute({ action: "list", workflowId: workflow.workflowId });
  assert.match(listed.content[0].text, /role=failed \(unavailable/);
  assert.equal((await f.calls()).length, 1);
});

test("workflow setup failure never opens a Herdr tab", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t);
  const workflowId = `herdr-setup-error-${process.pid}`;
  const runDir = path.join(os.tmpdir(), "pi-subagents", `workflow-${workflowId}`);
  await mkdir(runDir, { recursive: true });
  t.after(() => rm(runDir, { recursive: true, force: true }));
  await writeFile(path.join(runDir, "session-role"), "block session directory");
  await assert.rejects(f.execute({ lifecycle: "workflow", workflowId, agentId: "role", task: "do not start" }), { code: "EEXIST" });
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.calls(), []);
});

test("workflow finalization failure closes its Herdr tab and preserves the error", { timeout: 10000 }, async t => {
  const f = await herdrFixture(t);
  const workflowId = `herdr-finalize-error-${process.pid}`;
  const runDir = path.join(os.tmpdir(), "pi-subagents", `workflow-${workflowId}`);
  const record = path.join(testAgentDir, "runtime", "subagent-workflows", workflowId, "workflow.json");
  const controller = new AbortController();
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const pending = f.execute({ lifecycle: "workflow", workflowId, agentId: "role", task: "hold" }, controller.signal);
  await f.workerReady;
  // Make writes to the workflow record fail after launch, without mocking filesystem calls.
  const block = `${record}.${process.pid}.tmp`;
  await mkdir(block);
  t.after(() => rm(block, { recursive: true, force: true }));
  controller.abort();
  await assert.rejects(pending, { code: "EISDIR" });
  assert.deepEqual(f.closed, [f.owned[0].tab_id]);
  assert.equal(f.events.filter(e => e.name === "subagents:metrics-end/v1").length, 1);
});

const orcaTransport = await jiti.import(path.join(root, "orca-transport.ts"));
const { createLaunchPermit, claimLaunchPermit, revokeLaunchPermit, LAUNCH_PROTOCOL } = await import("../orca-launch.mjs");

test("Orca executable selection never falls through and never starts the Linux screen reader", () => {
  const { orcaExecutable, ownedOrcaTerminal } = orcaTransport;
  assert.equal(orcaExecutable({}, "linux"), "orca-ide");
  assert.equal(orcaExecutable({ ORCA_DEV_REPO_ROOT: "/dev" }, "linux"), "orca-dev");
  assert.equal(orcaExecutable({ ORCA_CLI_COMMAND: "/selected/broken", ORCA_DEV_REPO_ROOT: "/dev" }, "linux"), "/selected/broken");
  const receipt = { _meta: { runtimeId: "runtime" }, result: { terminal: { handle: "term_owned", incarnationId: "incarnation", executionHostId: "local", worktreeId: "work" } } };
  assert.deepEqual(ownedOrcaTerminal(receipt, "runtime", "work"), { handle: "term_owned" });
  for (const [runtime, work] of [["changed", "work"], ["runtime", "other"]]) assert.throws(() => ownedOrcaTerminal(receipt, runtime, work), /foreign/);
  delete receipt.result.terminal.incarnationId;
  assert.deepEqual(ownedOrcaTerminal(receipt, "runtime", "work"), { handle: "term_owned" });
});

async function orcaFixture(t, scenario = "normal") {
  const f = await herdrFixture(t, { headless: true, withUI: true });
  const cli = path.join(f.cwd, "orca-cli");
  const log = path.join(f.cwd, "orca-calls");
  await copyFile(path.join(root, "tests", "fixtures", "orca-cli.mjs"), cli);
  await chmod(cli, 0o700);
  const values = { ORCA_CLI_COMMAND: cli, ORCA_STRUCTURED_SESSION: "1", ORCA_AGENT_SESSION_ID: "caller-chat", ORCA_TEST_LOG: log, ORCA_TEST_CASE: scenario };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  return { ...f, log, execute: (params, ...args) => f.execute({ transport: "orca", ...params }, ...args),
    cliCalls: async () => (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse) };
}

test("Orca structured callers launch unfocused interactive workers with bridge-only results and resume flags", async t => {
  const f = await orcaFixture(t);
  const workflow = { lifecycle: "workflow", workflowId: `orca-resume-${process.pid}`, agentId: "role", task: "review", model: "stub/model", readOnly: true, maxTokens: 200 };
  for (let i = 0; i < 2; i++) {
    const result = await f.execute(workflow);
    assert.equal(result.details.results[0].status, "done", result.content[0].text);
    assert.equal(result.details.results[0].output, "stub result");
    assert.equal(result.details.results[0].usage.output, 3);
  }
  const calls = await f.calls();
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(!call.args.includes("--mode")); assert.ok(!call.args.includes("-p"));
    assert.ok(call.args.includes(path.join(root, "herdr-bridge.ts")));
    assert.ok(call.args.includes(path.join(root, "child-guard.ts")));
    assert.ok(call.args.includes(path.join(root, "max-tokens-override.ts")));
    assert.equal(call.readOnly, "read,grep,find,ls"); assert.equal(call.maxTokens, "100");
  }
  assert.ok(calls[1].args.includes("--session"));
  const cli = await f.cliCalls();
  const creates = cli.filter(args => args[1] === "create"), closes = cli.filter(args => args[1] === "close");
  assert.equal(creates.length, 2); assert.equal(closes.length, 2);
  for (const args of creates) {
    assert.ok(!args.includes("--focus")); assert.ok(args.includes("identity:caller"));
    const command = args[args.indexOf("--command") + 1];
    assert.doesNotMatch(command, /Task:|review|PI_SUBAGENT|MAX_TOKENS/);
  }
  assert.ok(!cli.some(args => args[1] === "send" || args[1] === "list"));
  await f.execute({ action: "closeWorkflow", workflowId: workflow.workflowId });
});

test("Orca cancel stops a background worker before delivering its result", async t => {
  const f = await orcaFixture(t);
  const started = await f.execute({ task: "hold", background: true });
  await f.workerReady;
  await f.execute({ action: "cancel", jobId: started.details.jobId });
  await f.delivered;
  assert.match(f.messages[0].message.content, /aborted|cancelled/i);
  const closes = (await f.cliCalls()).filter(args => args[1] === "close");
  assert.deepEqual(closes.map(args => args[args.indexOf("--terminal") + 1]), ["term_1"]);
});

for (const action of ["closeAgent", "closeWorkflow"]) {
  test(`Orca ${action} waits for observed process exit and closes only its owned handle`, async t => {
    const f = await orcaFixture(t);
    const workflow = { lifecycle: "workflow", workflowId: `orca-${action}-${process.pid}`, agentId: "role" };
    const pending = f.execute({ ...workflow, task: "hold" });
    await f.workerReady;
    const recordPath = path.join(testAgentDir, "runtime", "subagent-workflows", workflow.workflowId, "workflow.json");
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    const proof = record.agents.role.orcaRecovery;
    assert.ok(proof?.dir, "recovery is durable before Pi can begin");
    const result = await f.execute({ ...workflow, action });
    const worker = await pending;
    assert.equal(worker.details.results[0].status, "aborted");
    const closes = (await f.cliCalls()).filter(args => args[1] === "close");
    assert.deepEqual(closes.map(args => args[args.indexOf("--terminal") + 1]), ["term_1"]);
    assert.doesNotMatch(result.content[0].text, /unconfirmed/);
    if (action !== "closeWorkflow") await f.execute({ action: "closeWorkflow", workflowId: workflow.workflowId });
  });
}

test("Orca preflight failures fall back once, but allocation uncertainty never retries headlessly", async t => {
  const f = await orcaFixture(t, "unavailable");
  assert.equal((await f.execute({ task: "fallback" })).details.results[0].status, "done");
  assert.equal((await f.calls()).length, 1);
  assert.match(f.warnings[0].text, /Orca unavailable before launch[\s\S]*using headless/);
  process.env.ORCA_TEST_CASE = "lost-receipt";
  const result = await f.execute({ task: "must not retry" });
  assert.equal(result.details.results[0].status, "failed");
  assert.match(result.content[0].text, /allocation response lost/);
  assert.equal((await f.calls()).length, 1, "no child start without an authenticated allocation receipt");
  assert.equal((await f.cliCalls()).filter(args => args[1] === "create").length, 1);
  assert.match(result.details.results[0].cleanupWarning, /no terminal IDs were guessed/);
});

test("Orca refuses a successful process exit without Pi settlement proof", async t => {
  const f = await orcaFixture(t);
  const result = await f.execute({ task: "no settlement" });
  assert.equal(result.details.results[0].status, "failed");
  assert.equal(result.details.results[0].output, "stub result", "partial bridge output is retained, not inferred from the TUI");
  assert.equal((await f.calls()).length, 1);
  assert.equal((await f.cliCalls()).filter(args => args[1] === "close").length, 1);
});

test("Orca recovery persistence failure prevents any terminal allocation", async () => {
  const calls = [];
  const dispatch = new orcaTransport.OrcaDispatch(async args => {
    calls.push(args);
    assert.deepEqual(args, ["worktree", "current"]);
    return { _meta: { runtimeId: "runtime" }, result: { worktree: { hostId: "local", id: "work", identity: { key: "caller" } } } };
  });
  await dispatch.prepare();
  let proof;
  try {
    await assert.rejects(dispatch.run({ command: process.execPath, args: [], env: {}, cwd: os.tmpdir() }, new AbortController().signal,
      { stdout() {}, stderr() {} }, async saved => { proof = saved; throw Error("registry not writable"); }), /registry not writable/);
    assert.equal(calls.length, 1);
    assert.equal(dispatch.terminationUnconfirmed, false);
    assert.equal(await orcaTransport.orcaWorkerStopped(proof), true);
    if (proof.localBoot) {
      assert.equal(await orcaTransport.orcaWorkerStopped({ dir: "/missing-orca-proof", name: "worker", localBoot: proof.localBoot }), false);
      assert.equal(await orcaTransport.orcaWorkerStopped({ dir: "/missing-orca-proof", name: "worker", localBoot: { ...proof.localBoot, boot: "previous-boot" } }), true);
      assert.equal(await orcaTransport.orcaWorkerStopped({ dir: "/missing-orca-proof", name: "worker", localBoot: { machine: "foreign-host", boot: "previous-boot" } }), false);
    }
  } finally { await dispatch.cleanup(); }
});

test("Orca socket lease loss stops the child and records observed exit without terminal APIs", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-orca-lease-"));
  const channel = path.join(dir, "lease.sock");
  createLaunchPermit(dir);
  const server = createServer();
  server.listen(channel); await once(server, "listening");
  const connection = once(server, "connection");
  const runner = spawn(process.execPath, [path.join(root, "orca-worker.mjs"), channel], {
    env: { ...process.env, ORCA_TERMINAL_HANDLE: "term_owned" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const done = once(runner, "close");
  t.after(async () => { runner.kill("SIGTERM"); await done; await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  runner.stderr.resume();
  const [peer] = await connection;
  peer.on("error", () => {});
  const reader = createInterface({ input: peer });
  const [raw] = await once(reader, "line");
  assert.equal(JSON.parse(raw).handle, "term_owned");
  const ready = once(runner.stdout, "data");
  peer.write(JSON.stringify({ type: "start", command: process.execPath,
    args: ["-e", "console.log('started'); setInterval(() => {}, 1000)"], cwd: dir, env: {}, stoppedPath: path.join(dir, "stopped") }) + "\n");
  await ready;
  peer.destroy();
  await done;
  assert.equal(await orcaTransport.orcaWorkerStopped({ dir, name: "worker" }), true);
});

test("Orca cleanup refuses a stale runtime without relisting a replacement handle", async t => {
  const f = await orcaFixture(t, "changed-runtime");
  const result = await f.execute({ task: "normal" });
  assert.equal(result.details.results[0].status, "done");
  assert.match(result.details.results[0].cleanupWarning, /runtime changed/);
  assert.ok(!(await f.cliCalls()).some(args => args[1] === "close" || args[1] === "list"));
});

test("persisted Orca recovery ignores bridge claims and stale IDs until the runner proves exit", async t => {
  const f = await herdrFixture(t, { headless: true });
  const workflow = { lifecycle: "workflow", workflowId: `orca-proof-${process.pid}`, agentId: "role" };
  await f.execute({ ...workflow, task: "start" });
  const recordPath = path.join(testAgentDir, "runtime", "subagent-workflows", workflow.workflowId, "workflow.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  const dir = path.join(path.dirname(recordPath), "orca-proof"); await mkdir(dir);
  record.agents.role.orcaRecovery = { dir, name: "original-orca-worker", handle: "stale-id" };
  record.agents.role.terminationUnconfirmed = true;
  await writeFile(recordPath, JSON.stringify(record));
  await writeFile(path.join(dir, "exit.json"), JSON.stringify({ code: 0, settled: true, aborted: false }));
  const before = await readFile(recordPath, "utf8");
  const reloaded = loadWithFakePi({ profiles: false }).subagent;
  const execute = params => reloaded.execute("recovery", { cwd: f.cwd, transport: "headless", ...workflow, ...params }, undefined, undefined, { cwd: f.cwd, hasUI: false, modelRegistry: { find() {} } });
  for (const params of [{ task: "resume" }, { task: "fresh", freshSession: true }, { action: "closeAgent" }, { action: "closeWorkflow" }]) {
    await assert.rejects(execute(params), /Orca stop unconfirmed.*original-orca-worker/);
    assert.equal(await readFile(recordPath, "utf8"), before);
  }
  await writeFile(path.join(dir, "stopped"), "");
  assert.equal((await execute({ task: "resume" })).details.results[0].status, "done");
  assert.equal(JSON.parse(await readFile(recordPath, "utf8")).agents.role.orcaRecovery, undefined);
  await execute({ action: "closeWorkflow" });
});


for (const winner of ["recovery", "runner"]) {
  test(`Orca launch authorization has exactly one winner: ${winner}`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "orca-permit-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    createLaunchPermit(dir);
    const proof = { dir, name: "not yet allocated", launchProtocol: LAUNCH_PROTOCOL };
    if (winner === "recovery") {
      assert.equal(await orcaTransport.orcaWorkerStopped(proof), true);
      assert.equal(claimLaunchPermit(dir), false, "late runner cannot spawn");
      assert.equal(await orcaTransport.orcaWorkerStopped(proof), true, "revocation is durable");
    } else {
      assert.equal(claimLaunchPermit(dir), true);
      assert.equal(await orcaTransport.orcaWorkerStopped(proof), false, "claim is not exit proof");
      assert.equal(revokeLaunchPermit(dir), false);
      assert.equal(existsSync(path.join(dir, "stopped")), false);
      await writeFile(path.join(dir, "stopped"), "");
      assert.equal(await orcaTransport.orcaWorkerStopped(proof), true);
    }
  });
}

test("Orca permit revocation survives interruption before writing stopped; missing authorization fails closed", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "orca-revoked-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const proof = { dir, name: "worker", launchProtocol: LAUNCH_PROTOCOL };
  assert.equal(await orcaTransport.orcaWorkerStopped(proof), false);
  createLaunchPermit(dir);
  const { rename } = await import("node:fs/promises");
  await rename(path.join(dir, "permit"), path.join(dir, "revoked"));
  assert.equal(await orcaTransport.orcaWorkerStopped(proof), true);
  assert.equal(claimLaunchPermit(dir), false);
});

test("Orca late runner refuses a queued start frame after recovery revoked authorization", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "orca-late-"));
  const channel = path.join(dir, "lease.sock"), spawned = path.join(dir, "unexpected-child");
  createLaunchPermit(dir);
  const server = createServer();
  server.listen(channel); await once(server, "listening");
  const connection = once(server, "connection");
  const runner = spawn(process.execPath, [path.join(root, "orca-worker.mjs"), channel], { stdio: "ignore" });
  const done = once(runner, "close");
  t.after(async () => { runner.kill(); await done; await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  const [peer] = await connection;
  peer.on("error", () => {});
  const reader = createInterface({ input: peer });
  await once(reader, "line");
  assert.equal(await orcaTransport.orcaWorkerStopped({ dir, name: "worker", launchProtocol: LAUNCH_PROTOCOL }), true);
  peer.write(JSON.stringify({ type: "start", command: process.execPath, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(spawned)}, 'bad')`], cwd: dir, env: {} }) + "\n");
  await done;
  assert.equal(existsSync(spawned), false);
});

test("workflow transcript discovery rejects out-of-scope, malformed and wrong-schema files", async t => {
  const { recoverWorkflowSession } = await jiti.import(path.join(root, "workflow-session.ts"));
  const { symlink } = await import("node:fs/promises");
  const dir = await mkdtemp(path.join(os.tmpdir(), "orca-session-discovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const scoped = path.join(dir, "sessions"); await mkdir(scoped);
  const header = { type: "session", version: 3, id: "valid", timestamp: new Date().toISOString(), cwd: dir };
  const message = { type: "message", id: "m1", parentId: null, timestamp: header.timestamp, message: { role: "user", content: "prior conversation" } };
  const transcript = (h = header, m = message) => [h, m].map(JSON.stringify).join("\n") + "\n";
  const outside = path.join(dir, "outside.jsonl"); await writeFile(outside, transcript());
  await symlink(outside, path.join(scoped, "link.jsonl"));
  await writeFile(path.join(scoped, "bridge.jsonl"), JSON.stringify({ type: "message_end", message: message.message }));
  await writeFile(path.join(scoped, "wrong-cwd.jsonl"), transcript({ ...header, cwd: "/different" }));
  await writeFile(path.join(scoped, "broken-message.jsonl"), transcript(header, { ...message, message: { role: "assistant" } }));
  await writeFile(path.join(scoped, "truncated.jsonl"), transcript() + '{"type":');
  assert.equal(await recoverWorkflowSession(scoped, dir), undefined);
  const valid = path.join(scoped, "actual.jsonl"); await writeFile(valid, transcript());
  assert.equal(await recoverWorkflowSession(scoped, dir), valid);
  const linkedCwd = path.join(dir, "linked-cwd");
  await symlink(dir, linkedCwd);
  assert.equal(await recoverWorkflowSession(scoped, linkedCwd), valid);
  await writeFile(valid, transcript({ ...header, cwd: linkedCwd }));
  assert.equal(await recoverWorkflowSession(scoped, dir), valid);
});

test("first-dispatch crash recovers the real conversation after stop proof and extension reload", async t => {
  const f = await orcaFixture(t);
  const workflow = { lifecycle: "workflow", workflowId: `orca-first-crash-${process.pid}`, agentId: "role" };
  await f.execute({ ...workflow, task: "original conversation" });
  const recordPath = path.join(testAgentDir, "runtime", "subagent-workflows", workflow.workflowId, "workflow.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  const transcript = record.agents.role.sessionFile;
  const original = await readFile(transcript, "utf8");
  const dir = path.join(path.dirname(recordPath), "crash-proof"); await mkdir(dir);
  record.agents.role.orcaRecovery = { dir, name: "claimed original worker", launchProtocol: LAUNCH_PROTOCOL };
  record.agents.role.status = "running";
  delete record.agents.role.sessionFile;
  await writeFile(path.join(dir, "claimed"), "");
  await writeFile(recordPath, JSON.stringify(record));
  // A bridge-local session must never be mistaken for the actual Pi conversation.
  await mkdir(path.join(dir, "session"));
  await writeFile(path.join(dir, "session", "wrong.jsonl"), original);
  await writeFile(path.join(record.agents.role.sessionDir, "zzz-invalid.jsonl"), '{"type":"session"}\n');
  const reloaded = loadWithFakePi({ profiles: false }).subagent;
  const execute = params => reloaded.execute("reloaded", { cwd: f.cwd, transport: "headless", ...workflow, ...params }, undefined, undefined, { cwd: f.cwd, hasUI: false, modelRegistry: { find() {} } });
  await assert.rejects(execute({ task: "resume" }), /Orca stop unconfirmed/);
  await writeFile(path.join(dir, "stopped"), "");
  assert.equal((await execute({ task: "resume" })).details.results[0].status, "done");
  const call = (await f.calls()).at(-1);
  assert.equal(call.args[call.args.indexOf("--session") + 1], transcript);
  assert.equal(call.resumedSession, original, "resumed child reads its actual prior conversation");
  assert.equal(JSON.parse(await readFile(recordPath, "utf8")).agents.role.sessionFile, transcript, "invalid neighboring files never replace the recovered session");
  assert.equal(await readFile(transcript, "utf8"), original, "original conversation remains intact");
  await execute({ action: "closeWorkflow" });
});

test("closeWorkflow reconciles late Orca stop proof after final metadata writes fail", { timeout: 15000 }, async t => {
  const f = await orcaFixture(t);
  const workflow = { lifecycle: "workflow", workflowId: `orca-late-proof-${process.pid}`, agentId: "role" };
  const pending = f.execute({ ...workflow, task: "lose runner on signal" });
  await f.workerReady;
  const recordPath = path.join(testAgentDir, "runtime", "subagent-workflows", workflow.workflowId, "workflow.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  const block = `${recordPath}.${process.pid}.tmp`;
  await mkdir(block);
  t.after(() => rm(block, { recursive: true, force: true }));
  process.kill((await f.calls())[0].pid, "SIGUSR1");
  await assert.rejects(pending, { code: "EISDIR" });
  await assert.rejects(f.execute({ ...workflow, action: "closeWorkflow" }), /Orca stop unconfirmed/);
  await rm(block, { recursive: true });
  await writeFile(path.join(record.agents.role.orcaRecovery.dir, "stopped"), "");
  const closed = await f.execute({ ...workflow, action: "closeWorkflow" });
  assert.match(closed.content[0].text, /Closed workflow/);
  assert.equal(existsSync(recordPath), false);
});

test("Orca exact-handle close refuses staleness atomically and never closes a replacement", async t => {
  const f = await orcaFixture(t, "stale-handle");
  const result = await f.execute({ task: "normal" });
  assert.equal(result.details.results[0].status, "done");
  assert.match(result.details.results[0].cleanupWarning, /terminal_handle_stale/);
  const calls = await f.cliCalls();
  assert.deepEqual(calls.filter(args => args[1] === "close").map(args => args[args.indexOf("--terminal") + 1]), ["term_1"]);
  assert.equal(calls.some(args => args[1] === "list"), false);
});

test("extensions load in Pi", { skip: spawnSync("sh", ["-lc", "command -v pi"]).status !== 0 }, () => {
  const extensions = [path.join(root, "index.ts")];
  for (const args of [extensions.flatMap(extension => ["-e", extension])]) {
    const result = spawnSync("pi", ["--list-models", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
});

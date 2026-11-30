import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadExecutionModel, resolveExecutionModel } from "../execution-model.ts";

const herdr = { HERDR_SOCKET_PATH: "/tmp/herdr.sock", HERDR_PANE_ID: "caller" };
const resolve = (config, options = {}) => resolveExecutionModel({ config, env: herdr, platform: "linux", ...options });
const fallback = result => {
  assert.equal(result.executionModel, "headless");
  assert.ok(result.warnings.some(warning => /using headless/i.test(warning)), "explain the fallback");
};

test("missing configuration defaults to headless even inside Orca/Herdr", () => {
  for (const config of [undefined, {}, { unrelated: true }]) {
    for (const env of [herdr, { ORCA_TERMINAL_HANDLE: "structworker_caller", ORCA_STRUCTURED_SESSION: "1", ORCA_AGENT_SESSION_ID: "chat", ORCA_CLI_COMMAND: "/installed" }])
      assert.deepEqual(resolve(config, { env }), { executionModel: "headless", warnings: [] });
  }
});

test("executionModel accepts headless/herdr and explicit Orca fails visibly without context", () => {
  for (const executionModel of ["headless", "herdr"]) {
    assert.deepEqual(resolve({ executionModel }), { executionModel, warnings: [] });
  }
  assert.throws(() => resolve({ executionModel: "orca" }), /Explicit Orca.*no fallback/);
  for (const env of [{ ORCA_TERMINAL_HANDLE: "term_caller" }, { ORCA_STRUCTURED_SESSION: "1", ORCA_AGENT_SESSION_ID: "chat" }]) {
    assert.deepEqual(resolve({ executionModel: "orca" }, { env }), { executionModel: "orca", warnings: [] });
    assert.equal(resolve(null, { transport: "orca", env }).executionModel, "orca");
    assert.throws(() => resolve({ executionModel: "orca" }, { env, platform: "win32" }), /Explicit Orca.*no fallback/);
  }
  for (const env of [{}, { ORCA_ENVIRONMENT: "local" }, { ORCA_STRUCTURED_SESSION: "1" }, { ORCA_AGENT_SESSION_ID: "chat" }, { ORCA_TERMINAL_HANDLE: " " }])
    assert.throws(() => resolve({ executionModel: "orca" }, { env }), /Explicit Orca.*no fallback/);
});

test("invalid config shapes and executionModel values warn and fall back", () => {
  for (const config of [null, [], true, 1, "herdr", { executionModel: null }, ...[
    "", "HEADLESS", "unknown", "herdr-tab", "herdr-core", false, 42, [], {},
  ].map(executionModel => ({ executionModel }))]) fallback(resolve(config));
});

test("executionModel takes precedence over the legacy key, including invalid values", () => {
  assert.deepEqual(resolve({ executionModel: "headless", defaultTransport: "herdr-tab" }), { executionModel: "headless", warnings: [] });
  assert.deepEqual(resolve({ executionModel: "herdr", defaultTransport: "invalid" }), { executionModel: "herdr", warnings: [] });
  fallback(resolve({ executionModel: null, defaultTransport: "herdr-tab" }));
});

test("legacy defaultTransport is deprecated; herdr-tab still auto-detects", () => {
  for (const [defaultTransport, env, expected] of [
    ["headless", herdr, "headless"], ["herdr-tab", herdr, "herdr"], ["herdr-tab", {}, "headless"],
  ]) {
    const result = resolve({ defaultTransport }, { env });
    assert.equal(result.executionModel, expected);
    assert.ok(result.warnings.some(warning => /defaultTransport.*deprecated.*executionModel/i.test(warning)));
    if (defaultTransport === "herdr-tab" && expected === "headless") fallback(result);
  }
  for (const defaultTransport of [null, "herdr", "orca", "herdr-core", "bad", 1]) fallback(resolve({ defaultTransport }));
});

test("Herdr requires its own usable local terminal context, not just a marker", () => {
  const contexts = [
    {}, { HERDR_ENV: "1" }, { HERDR_PANE_ID: "pane" }, { HERDR_SOCKET_PATH: "/tmp/h.sock" },
    { HERDR_SOCKET_PATH: "relative.sock", HERDR_PANE_ID: "pane" },
    { HERDR_SOCKET_PATH: "/tmp/h.sock", HERDR_PANE_ID: " " },
    { HC_TERMINAL_ID: "terminal", HC_SOCKET_PATH: "/tmp/core.sock" },
  ];
  for (const env of contexts) fallback(resolve({ executionModel: "herdr" }, { env }));
  fallback(resolve({ executionModel: "herdr" }, { platform: "win32" }));
  assert.equal(resolve({ executionModel: "herdr" }, {
    env: { HERDR_SOCKET_PATH: "/tmp/h.sock", HERDR_WORKSPACE_ID: "workspace" },
  }).executionModel, "herdr");
});

test("per-call transport maps to the new models and overrides configuration", () => {
  for (const config of [{ executionModel: "orca" }, { defaultTransport: "bad" }, null]) {
    for (const transport of ["headless", "herdr"]) {
      assert.deepEqual(resolve(config, { transport }), { executionModel: transport, warnings: [] });
    }
    assert.throws(() => resolve(config, { transport: "orca" }), /Explicit Orca.*no fallback/);
  }
  const legacy = resolve({ executionModel: "headless" }, { transport: "herdr-tab" });
  assert.equal(legacy.executionModel, "herdr");
  assert.match(legacy.warnings[0], /transport.*herdr-tab.*deprecated/i);
  fallback(resolve({}, { transport: "herdr-tab", env: {} }));
  fallback(resolve({}, { transport: "herdr", env: {} }));
  for (const transport of [null, "invalid", "herdr-core", 1]) fallback(resolve({}, { transport }));
});

test("config read errors and malformed JSON never block dispatch", () => {
  const options = { env: herdr, platform: "linux" };
  const load = read => loadExecutionModel("/config/subagents.json", options, read);
  assert.deepEqual(load(() => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); }), { executionModel: "headless", warnings: [] });
  for (const code of ["EACCES", "EISDIR", "EIO"]) {
    const result = load(() => { throw Object.assign(new Error("unreadable"), { code }); });
    fallback(result);
    assert.match(result.warnings[0], /\/config\/subagents\.json/);
  }
  for (const text of ["{bad", "", "null", "[]", '"herdr"']) fallback(load(() => text));
  assert.deepEqual(loadExecutionModel("/config/subagents.json", { ...options, transport: "herdr" }, () => {
    assert.fail("a per-call override must not read the ignored config");
  }), { executionModel: "herdr", warnings: [] });
});

test("config loader reads JSON from disk and observes edits on the next call", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-execution-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "subagents.json");
  const load = () => loadExecutionModel(configPath, { env: herdr, platform: "linux" });
  assert.deepEqual(load(), { executionModel: "headless", warnings: [] });
  await writeFile(configPath, JSON.stringify({ executionModel: "herdr" }));
  assert.deepEqual(load(), { executionModel: "herdr", warnings: [] });
  await writeFile(configPath, JSON.stringify({ executionModel: "headless" }));
  assert.deepEqual(load(), { executionModel: "headless", warnings: [] });
});

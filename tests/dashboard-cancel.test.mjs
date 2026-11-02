import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink, utimes } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { DashboardStore, readDashboardState, requestCancel, jobIsStale } from "../dashboard-state.ts";
import { renderDashboard } from "../dashboard.ts";
const root = path.resolve(import.meta.dirname, "..");
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-dashboard-cancel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new DashboardStore(dir);
  const id = await store.start({ jobId: "bg-1", agent: "reviewer", task: "Check cancellation", cwd: dir, session: "s", startedAt: Date.now() });
  return { dir, store, id };
}

test("cancel is routed only to its owner and consumed exactly once", async t => {
  const { dir, store, id } = await fixture(t);
  const other = new DashboardStore(dir);
  const otherId = await other.start({ jobId: "bg-1", agent: "other", task: "Other session", cwd: dir, session: "other", startedAt: Date.now() });
  await requestCancel(id, dir);
  assert.deepEqual(await other.tick([id, otherId]), []);
  assert.ok(await stat(path.join(dir, "cancel", id)));
  assert.deepEqual(await store.tick([id]), [id]);
  assert.deepEqual(await store.tick([id]), []);
  await assert.rejects(stat(path.join(dir, "cancel", id)), { code: "ENOENT" });
  await store.finish(id, "aborted", "Cancelled by dashboard");
  assert.equal((await readDashboardState(dir)).jobs.find(j => j.id === otherId).status, "running");
  await assert.rejects(requestCancel(id, dir), /no longer running/);
});

test("cancel rejects traversal, unknown jobs, dead or stale owners", async t => {
  const { dir, id } = await fixture(t);
  for (const bad of ["../escape", "a/b", "", ".", "..", "a".repeat(129)]) await assert.rejects(requestCancel(bad, dir), /Invalid/);
  await assert.rejects(requestCancel("unknown", dir), /no longer running/);
  const state = await readDashboardState(dir);
  state.jobs[0].updatedAt = Date.now() - 20_000;
  await writeFile(path.join(dir, "state.json"), JSON.stringify(state));
  assert.equal(jobIsStale(state.jobs[0]), true);
  assert.match(renderDashboard(state.jobs).join("\n"), /stale/);
  await assert.rejects(requestCancel(id, dir), /no longer running/);
});

test("malformed and symlink requests are discarded without touching targets", async t => {
  const { dir, store, id } = await fixture(t);
  await mkdir(path.join(dir, "cancel"));
  const file = path.join(dir, "cancel", id);
  await writeFile(file, "not json");
  assert.deepEqual(await store.tick([id]), []);
  const target = path.join(dir, "keep");
  await writeFile(target, "do not change");
  await symlink(target, file);
  assert.deepEqual(await store.tick([id]), []);
  assert.equal(await readFile(target, "utf8"), "do not change");
  await assert.rejects(stat(file), { code: "ENOENT" });
});

test("completed jobs clean pending cancellation and heartbeat refreshes live rows", async t => {
  const { dir, store, id } = await fixture(t);
  const before = (await readDashboardState(dir)).jobs[0].updatedAt;
  await new Promise(r => setTimeout(r, 5));
  await store.tick([id]);
  assert.ok((await readDashboardState(dir)).jobs[0].updatedAt > before);
  await requestCancel(id, dir);
  await store.finish(id, "done", "Finished first");
  await assert.rejects(stat(path.join(dir, "cancel", id)), { code: "ENOENT" });
});

test("independent processes merge state without lost jobs", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-dashboard-processes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const code = `import {DashboardStore} from ${JSON.stringify(path.join(root, "dashboard-state.ts"))}; await new DashboardStore(process.argv[1]).start({jobId:'bg-1',agent:'fixture',task:'parallel writer',session:'fixture',cwd:process.cwd(),startedAt:Date.now()});`;
  await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, dir]);
    let stderr = ""; child.stderr.on("data", d => stderr += d);
    child.on("error", reject); child.on("close", code => code === 0 ? resolve() : reject(new Error(stderr)));
  })));
  const { jobs } = await readDashboardState(dir);
  assert.equal(jobs.length, 8);
  assert.equal(new Set(jobs.map(j => j.id)).size, 8);
});

test("invalid state is reported and never overwritten", async t => {
  const { dir, store } = await fixture(t);
  const file = path.join(dir, "state.json"); await writeFile(file, "broken");
  await assert.rejects(store.tick([]), SyntaxError);
  assert.equal(await readFile(file, "utf8"), "broken");
  await assert.rejects(stat(path.join(dir, "state.lock")), { code: "ENOENT" });
});

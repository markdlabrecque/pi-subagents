import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DashboardStore, readDashboardState } from "../dashboard-state.ts";

test("invalid cancellation payloads do not abort a job or stop its heartbeat", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-dashboard-request-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new DashboardStore(dir);
  const id = await store.start({ jobId: "bg-1", session: "test", agent: "worker", task: "Wait", cwd: dir, startedAt: Date.now() });
  await mkdir(join(dir, "cancel"));
  for (const payload of [null, [], 1, "text", {}, { owner: store.owner, requestedAt: Date.now() + 60000 }, { owner: store.owner, requestedAt: "now" }]) {
    await writeFile(join(dir, "cancel", id), JSON.stringify(payload));
    assert.deepEqual(await store.tick([id]), [], JSON.stringify(payload));
    const { jobs } = await readDashboardState(dir);
    assert.equal(jobs[0].status, "running");
    assert.ok(Date.now() - jobs[0].updatedAt < 1000);
  }
});

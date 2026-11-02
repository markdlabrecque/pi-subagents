import test from "node:test";
import assert from "node:assert/strict";
import { createJobCards } from "../job-cards.ts";

function fixture(cancel = () => true) {
  const emitted = [], entries = [], handlers = new Map(), cancelled = [], warnings = [];
  let branch = entries, session = "/tmp/card-session.jsonl";
  const pi = {
    events: { emit(name, card) { emitted.push(structuredClone(card)); }, on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); } },
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data: structuredClone(data) }); },
  };
  const ctx = { sessionManager: { getSessionFile: () => session, getBranch: () => branch, getEntries: () => entries }, ui: { notify: m => warnings.push(m) } };
  const cards = createJobCards(pi, id => { cancelled.push(id); return cancel(id); });
  cards.restore(ctx);
  return { pi, ctx, cards, emitted, entries, cancelled, warnings, setBranch: v => branch = v, setSession: v => session = v,
    action(overrides = {}) { handlers.get("herdr-web-ui:card:action")?.({ version: 1, cardId: emitted.at(-1).id, actionId: "cancel", revision: "bridge-revision", pid: process.pid, sessionFile: session, ...overrides }); } };
}

test("wire fields are bounded plain text, no invented progress; terminal update reuses ID without actions", () => {
  const f = fixture();
  const h = f.cards.start("bg-1", "a\x00".repeat(2000), "task\x1b".repeat(2000), Date.now() - 2345);
  const start = f.emitted.at(-1);
  assert.equal(start.version, 1); assert.match(start.id, /^subagents:[a-f0-9-]+$/);
  assert.equal(start.subtitle.length, 1000);
  for (const field of start.fields) { assert.ok(field.value.length <= 2000); assert.doesNotMatch(field.value, /[\x00\x1b]/); }
  assert.equal(start.progress, undefined); assert.equal(start.actions[0].id, "cancel");
  assert.equal(start.fields.find(f => f.label === "Elapsed").value, "2s at update");
  f.cards.finish(h, "done", "result", "1/1 completed");
  assert.equal(f.emitted.at(-1).id, start.id); assert.deepEqual(f.emitted.at(-1).actions, []);
  assert.equal(f.emitted.at(-1).fields.find(f => f.label === "State").value, "done");
  f.action(); assert.deepEqual(f.cancelled, []);
});

test("exact action event checks version, PID, session, namespace, known card and advertised action", () => {
  const f = fixture(); f.cards.start("bg-1", "worker", "task", Date.now());
  const id = f.emitted.at(-1).id;
  for (const bad of [{version:2}, {pid:process.pid+1}, {sessionFile:"other"}, {cardId:"other:bg-1"}, {cardId:"subagents:unknown"}, {actionId:"execute"}, {extra:true}, {revision:""}, {revision:12}, {revision:"\x00"}]) f.action(bad);
  assert.deepEqual(f.cancelled, []);
  f.action({cardId:id}); f.action({cardId:id});
  assert.deepEqual(f.cancelled, ["bg-1"]); assert.deepEqual(f.emitted.at(-1).actions, []);
  assert.equal(f.emitted.at(-1).fields.find(f => f.label === "State").value, "cancelling");
});

test("unowned job fails closed and changed current session rejects actions and late results", () => {
  const f = fixture(() => false); f.cards.start("bg-1", "a", "task", Date.now()); f.action();
  assert.equal(f.emitted.at(-1).fields.find(f => f.label === "State").value, "interrupted");
  const h = f.cards.start("bg-2", "a", "task", Date.now()); const before = f.emitted.length;
  f.setSession("new-session"); f.action(); f.cards.finish(h, "done", "late");
  assert.equal(f.emitted.length, before); assert.deepEqual(f.cancelled, ["bg-1"]);
});

test("32 distinct IDs across terminal jobs, restore and branches; further jobs still get handles but no card", () => {
  const f = fixture();
  for (let i = 0; i < 32; i++) { const h = f.cards.start(`bg-${i}`, "a", "task", Date.now()); f.cards.finish(h, "done", "done"); }
  assert.equal(new Set(f.emitted.map(c => c.id)).size, 32);
  f.cards.start("overflow", "a", "task", Date.now()); f.cards.start("overflow2", "a", "task", Date.now());
  assert.equal(f.emitted.length, 64); assert.equal(f.warnings.length, 1);
  f.setBranch([]); f.cards.restore(f.ctx);
  assert.equal(f.emitted.at(-1).title, "Background card unavailable");
  const before = f.emitted.length; f.cards.start("overflow3", "a", "task", Date.now()); assert.equal(f.emitted.length, before);
});

test("reload reconstructs branch snapshots as interrupted, never restores ownership or late prior-runtime result", () => {
  const f = fixture(); const h = f.cards.start("bg-1", "a", "task", Date.now()); const id = f.emitted.at(-1).id;
  f.cards.restore(f.ctx); assert.equal(f.emitted.at(-1).id, id);
  assert.equal(f.emitted.at(-1).fields.find(f => f.label === "State").value, "interrupted");
  f.action(); assert.deepEqual(f.cancelled, []);
  const before = f.emitted.length; f.cards.finish(h, "done", "late"); assert.equal(f.emitted.length, before);
  f.cards.shutdown(); assert.equal(f.cards.isCurrent(h), false); f.action(); assert.deepEqual(f.cancelled, []);
});

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// B1 v1 wire contract. Keep runtime independent of the Ovis source tree.
export const CARD_LIMIT = 32;
const HISTORY = "subagents:job-card-v1";
const UPSERT = "herdr-web-ui:card";
const ACTION = "herdr-web-ui:card:action";
type State = "running" | "cancelling" | "done" | "failed" | "aborted" | "interrupted";
interface CardJob {
  id: string; jobId: string; agent: string; task: string; startedAt: number;
  state: State; endedAt?: number; result?: string; counts?: string;
}
export interface CardHandle { epoch: number; id?: string }
const text = (value: string, max: number) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, max) || "(empty)";

export function createJobCards(pi: ExtensionAPI, cancel: (id: string) => boolean) {
  let ctx: ExtensionContext | undefined;
  let session: string | undefined;
  let epoch = 0;
  let jobs = new Map<string, CardJob>();
  let occupied = new Set<string>();
  let warned = false;
  const current = () => Boolean(ctx && session && ctx.sessionManager.getSessionFile?.() === session);
  const save = () => { if (current()) pi.appendEntry(HISTORY, [...jobs.values()].map(j => ({ ...j }))); };
  const publish = (j: CardJob) => {
    if (!current()) return;
    const elapsed = Math.max(0, (j.endedAt ?? Date.now()) - j.startedAt);
    pi.events.emit(UPSERT, {
      version: 1, id: j.id, kind: "task", title: `Background job ${j.jobId}`,
      subtitle: text(j.agent, 1000),
      fields: [
        { label: "Agent", value: text(j.agent, 2000) },
        { label: "Task", value: text(j.task, 2000) },
        { label: "State", value: j.state },
        { label: "Elapsed", value: `${Math.floor(elapsed / 1000)}s at update` },
        ...(j.counts ? [{ label: "Results", value: text(j.counts, 2000) }] : []),
        ...(j.result ? [{ label: "Result", value: text(j.result, 2000) }] : []),
      ],
      actions: j.state === "running" ? [{ id: "cancel", label: "Cancel job" }] : [],
      updatedAt: Date.now(),
    });
  };
  const unsubscribe = pi.events.on(ACTION, (value: unknown) => {
    if (!current() || !value || typeof value !== "object" || Array.isArray(value)) return;
    const a = value as Record<string, unknown>;
    const keys = ["version", "cardId", "actionId", "revision", "pid", "sessionFile"];
    if (Object.keys(a).length !== keys.length || !Object.keys(a).every(k => keys.includes(k))
      || a.version !== 1 || a.pid !== process.pid || a.sessionFile !== session
      || a.actionId !== "cancel" || typeof a.revision !== "string" || !a.revision.length || a.revision.length > 128
      || /[\u0000-\u001f\u007f]/.test(a.revision) || typeof a.cardId !== "string" || !a.cardId.startsWith("subagents:")) return;
    const j = jobs.get(a.cardId);
    if (!j || j.state !== "running") return;
    // Synchronous ownership/state check and cancellation. The bridge owns revision validation.
    if (cancel(j.jobId)) {
      // The package cancellation path may already have published this transition.
      if (j.state !== "running") return;
      j.state = "cancelling";
    } else {
      j.state = "interrupted"; j.endedAt = Date.now(); j.result = "Job is no longer owned by this runtime.";
    }
    save(); publish(j);
  });
  return {
    restore(context: ExtensionContext) {
      ctx = context; session = ctx.sessionManager.getSessionFile?.(); epoch++; warned = false;
      jobs = new Map();
      // Reserve IDs from all branches because v1 has no delete/eviction event.
      occupied = new Set();
      for (const entry of ctx.sessionManager.getEntries?.() ?? []) {
        if (entry.type === "custom" && entry.customType === HISTORY && Array.isArray(entry.data)) {
          for (const j of entry.data as CardJob[]) if (occupied.size < CARD_LIMIT) occupied.add(j.id);
        }
      }
      // Only this branch's snapshots count. Never revive cancellation authority after reload.
      for (const entry of ctx.sessionManager.getBranch?.() ?? []) {
        if (entry.type !== "custom" || entry.customType !== HISTORY || !Array.isArray(entry.data)) continue;
        jobs = new Map((entry.data as CardJob[]).slice(0, CARD_LIMIT).map(j => [j.id, { ...j }]));
      }
      for (const j of jobs.values()) occupied.add(j.id);
      // Neutralize abandoned-branch cards without republishing their task/result text.
      if (current()) for (const id of occupied) if (!jobs.has(id)) pi.events.emit(UPSERT, {
        version: 1, id, kind: "task", title: "Background card unavailable",
        fields: [{ label: "State", value: "Not on the current branch" }], actions: [], updatedAt: Date.now(),
      });
      for (const j of jobs.values()) {
        if (j.state === "running" || j.state === "cancelling") {
          j.state = "interrupted"; j.endedAt = Date.now(); j.result = "Previous runtime ended; this runtime does not own the job.";
        }
        publish(j);
      }
      save();
    },
    start(jobId: string, agent: string, task: string, startedAt: number): CardHandle {
      const handle: CardHandle = { epoch };
      if (!current()) return handle;
      if (occupied.size >= CARD_LIMIT) {
        if (!warned) { ctx?.ui.notify("Card limit reached: only the first 32 background jobs in this session have cards. Use /subagents for later jobs.", "warning"); warned = true; }
        return handle;
      }
      const j: CardJob = { id: `subagents:${randomUUID()}`, jobId, agent: text(agent, 2000), task: text(task, 2000), startedAt, state: "running" };
      handle.id = j.id; occupied.add(j.id); jobs.set(j.id, j); save(); publish(j); return handle;
    },
    isCurrent(handle: CardHandle) { return handle.epoch === epoch; },
    suspend() { epoch++; ctx = undefined; session = undefined; },
    cancelling(jobId: string) {
      for (const j of jobs.values()) if (j.jobId === jobId && j.state === "running") { j.state = "cancelling"; save(); publish(j); }
    },
    finish(handle: CardHandle, state: "done" | "failed" | "aborted", result: string, counts?: string) {
      if (handle.epoch !== epoch || !handle.id) return;
      const j = jobs.get(handle.id); if (!j) return;
      Object.assign(j, { state, result: text(result, 2000), counts, endedAt: Date.now() }); save(); publish(j);
    },
    shutdown() {
      for (const j of jobs.values()) if (j.state === "running" || j.state === "cancelling") { j.state = "interrupted"; j.endedAt = Date.now(); j.result = "Runtime shut down; cancellation requested."; }
      save(); epoch++; ctx = undefined; session = undefined; unsubscribe?.();
    },
  };
}

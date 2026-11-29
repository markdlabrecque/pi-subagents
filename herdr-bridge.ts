import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Explicitly loaded in the interactive child, never in the parent. */
export default function (pi: ExtensionAPI) {
  const dir = process.env.PI_SUBAGENT_BRIDGE_DIR;
  if (process.env.PI_SUBAGENT_CHILD !== "1" || !dir) return;
  let outcome: { aborted: boolean; sessionFile?: string } | undefined;
  const append = (event: object) => {
    if (!outcome) fs.appendFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });
  };
  pi.on("session_start", () => {
    fs.writeFileSync(path.join(dir, "ready"), "", { mode: 0o600, flag: "wx" });
  });
  pi.on("agent_start", () => append({ type: "agent_start" }));
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    const { role, provider, model, usage, stopReason, errorMessage } = message;
    // Only text and metadata are used by the parent. Avoid copying images, tool
    // inputs, or reasoning to the bridge; leave the complete transcript in Pi.
    const text = message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    append({ type: "message_end", message: { role, provider, model, usage, stopReason, errorMessage: errorMessage?.slice(0, 4096),
      content: [{ type: "text", text: text.length > 64 * 1024 ? `${text.slice(0, 64 * 1024)}\n[Bridge output truncated]` : text }] } });
  });
  pi.on("tool_execution_start", ({ toolName }) => append({ type: "tool_execution_start", toolName }));
  pi.on("tool_execution_end", ({ toolName }) => append({ type: "tool_execution_end", toolName }));
  pi.on("agent_settled", ({ aborted }, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    const sessionFile = file && path.dirname(path.resolve(file)) === path.join(dir, "session") ? path.basename(file) : undefined;
    outcome = { aborted, sessionFile };
    ctx.shutdown();
  });
  // Pi 1.6 requests shutdown asynchronously. Publish only at process exit,
  // after session_shutdown and any final transcript writes, not at agent_end.
  process.once("exit", code => {
    try {
      const temp = path.join(dir, "exit.tmp");
      fs.writeFileSync(temp, JSON.stringify({ code, settled: !!outcome, aborted: outcome?.aborted ?? false, sessionFile: outcome?.sessionFile }), { mode: 0o600 });
      fs.renameSync(temp, path.join(dir, "exit.json"));
    } catch { /* Parent cancellation may already have discarded the scratch directory. */ }
  });
}

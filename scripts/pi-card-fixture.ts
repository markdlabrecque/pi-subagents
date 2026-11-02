// QA only. Real Pi API/event bus and real subagent implementation; deterministic child processes.
import { appendFileSync, writeFileSync } from "node:fs";
import subagents from "../index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const root = process.env.PI_CARD_QA_ROOT;
  if (!root || !root.startsWith("/tmp/pi-card-b2-")) throw new Error("QA fixture requires isolated temporary root");
  let tool: any;
  subagents({ ...pi,
    registerTool(t: any) { if (t.name === "subagent") tool = t; pi.registerTool(t); },
    // Fixture completion must not start a paid/unconfigured provider turn.
    sendMessage(message: any, options: any) { pi.sendMessage(message, { ...options, triggerTurn: false }); },
  });
  pi.events.on("herdr-web-ui:card", card => appendFileSync(`${root}/events.jsonl`, JSON.stringify({ type: "card", pid: process.pid, card }) + "\n"));
  pi.events.on("herdr-web-ui:card:action", action => appendFileSync(`${root}/events.jsonl`, JSON.stringify({ type: "action", action }) + "\n"));
  pi.on("session_start", (_e, ctx) => {
    writeFileSync(`${root}/ready.json`, JSON.stringify({ pid: process.pid, sessionFile: ctx.sessionManager.getSessionFile() }));
  });
  pi.registerCommand("card-qa", {
    description: "Start an actual background job with a local deterministic child, not a model",
    async handler(args, ctx) {
      const task = args === "complete" ? "Complete local fixture after release file" : "Wait for cancellation from the Ovis card button";
      const result = await tool.execute("card-qa", { agent: "fixture", task, background: true, agentScope: "user", confirmProjectAgents: false }, undefined, undefined, ctx);
      appendFileSync(`${root}/dispatch.jsonl`, JSON.stringify(result) + "\n");
    },
  });
}

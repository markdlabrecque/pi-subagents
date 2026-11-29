import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const HERDR_DELEGATION_TOOLS = ["subagent", "herdr_layout", "herdr_agent", "herdr_pane"];
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

/** Enforce child tool restrictions even on resumed sessions. */
export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD !== "1") return;
  const readOnly = process.env.PI_SUBAGENT_READ_ONLY_TOOLS;
  const allowed = readOnly === undefined ? undefined : READ_ONLY_TOOLS.filter(tool => readOnly.split(",").includes(tool));
  const excluded = process.env.PI_SUBAGENT_BRIDGE_DIR ? HERDR_DELEGATION_TOOLS : ["subagent"];
  pi.on("tool_call", (event) => {
    if (allowed && !allowed.includes(event.toolName)) return { block: true, reason: "Tool is not allowed in this read-only subagent" };
    if (excluded.includes(event.toolName)) return { block: true, reason: "Sub-subagents are disabled" };
  });
}

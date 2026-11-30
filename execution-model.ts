import { readFileSync } from "node:fs";

export const EXECUTION_MODELS = ["headless", "herdr", "orca"] as const;
export const TRANSPORTS = [...EXECUTION_MODELS, "herdr-tab"] as const;
export type ExecutionModel = typeof EXECUTION_MODELS[number];
export type Transport = typeof TRANSPORTS[number];
export interface ExecutionResolution {
  executionModel: ExecutionModel;
  warnings: string[];
}
interface ResolveOptions {
  config?: unknown;
  transport?: unknown;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** Availability check only: never connect to a socket or consult focused UI state. */
export function hasHerdrContext(env: NodeJS.ProcessEnv, platform = process.platform): boolean {
  return platform !== "win32" && Boolean(env.HERDR_SOCKET_PATH?.startsWith("/") &&
    (env.HERDR_PANE_ID?.trim() || env.HERDR_WORKSPACE_ID?.trim()));
}

/** Both terminal callers and structured Orca chats carry an explicit caller identity. */
export function hasOrcaContext(env: NodeJS.ProcessEnv, platform = process.platform): boolean {
  return platform !== "win32" && Boolean(env.ORCA_TERMINAL_HANDLE?.trim() ||
    (env.ORCA_STRUCTURED_SESSION && env.ORCA_AGENT_SESSION_ID?.trim()));
}

const fallback = (reason: string, warnings: string[] = []): ExecutionResolution => ({
  executionModel: "headless", warnings: [...warnings, `Subagents: ${reason}; using headless.`],
});

/** Precedence: per-call transport > executionModel > legacy defaultTransport > headless. */
export function resolveExecutionModel({ config, transport, env, platform = process.platform }: ResolveOptions): ExecutionResolution {
  const warnings: string[] = [];
  let selected: unknown = "headless";
  if (transport !== undefined) {
    if (!TRANSPORTS.includes(transport as Transport)) return fallback("invalid transport override (expected headless, herdr, orca, or deprecated herdr-tab)");
    selected = transport;
    if (selected === "herdr-tab") warnings.push("Subagents: transport herdr-tab is deprecated; use transport herdr or headless explicitly.");
  } else if (config !== undefined) {
    if (!config || typeof config !== "object" || Array.isArray(config)) return fallback("subagents.json must contain a JSON object");
    if (Object.hasOwn(config, "executionModel")) {
      selected = (config as Record<string, unknown>).executionModel;
      if (!EXECUTION_MODELS.includes(selected as ExecutionModel)) return fallback("invalid executionModel in subagents.json (expected headless, herdr, orca)");
    } else if (Object.hasOwn(config, "defaultTransport")) {
      selected = (config as Record<string, unknown>).defaultTransport;
      if (selected !== "headless" && selected !== "herdr-tab") return fallback("invalid defaultTransport in subagents.json (expected headless or herdr-tab)");
      warnings.push("Subagents: defaultTransport is deprecated; migrate to executionModel: headless or herdr explicitly.");
    }
  }
  if (selected === "orca") {
    if (!hasOrcaContext(env, platform)) throw new Error("Explicit Orca selection requires a terminal or structured-session caller context on a non-Windows host; no fallback was attempted");
    return { executionModel: "orca", warnings };
  }
  if (selected === "herdr" || selected === "herdr-tab") {
    if (!hasHerdrContext(env, platform)) return fallback("Herdr requires a local absolute HERDR_SOCKET_PATH and HERDR_PANE_ID or HERDR_WORKSPACE_ID on a non-Windows host", warnings);
    return { executionModel: "herdr", warnings };
  }
  return { executionModel: "headless", warnings };
}

/** Read once per dispatch; explicit overrides do not read the ignored config. */
export function loadExecutionModel(configPath: string, options: Omit<ResolveOptions, "config">,
  readConfig: (file: string) => string = file => readFileSync(file, "utf8")): ExecutionResolution {
  if (options.transport !== undefined) return resolveExecutionModel(options);
  let text: string;
  try { text = readConfig(configPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return resolveExecutionModel(options);
    return fallback(`could not read ${configPath}`);
  }
  let config: unknown;
  try { config = JSON.parse(text); }
  catch { return fallback(`malformed JSON in ${configPath}`); }
  return resolveExecutionModel({ ...options, config });
}

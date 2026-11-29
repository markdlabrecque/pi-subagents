import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

/** Read-only discovery after stop proof. Never look in the bridge's session directory. */
export async function recoverWorkflowSession(sessionDir: string, cwd: string): Promise<string | undefined> {
  const [root, canonicalCwd] = await Promise.all([sessionDir, cwd].map(dir => realpath(dir).catch(() => undefined)));
  if (!root || !canonicalCwd) return;
  const candidates: { file: string; timestamp: number }[] = [];
  for (const name of await readdir(root)) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(root, name);
    const stat = await lstat(file).catch(() => undefined);
    if (!stat?.isFile() || stat.size > 50 * 1024 * 1024) continue;
    try {
      const [header, ...entries] = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      if (header?.type !== "session" || header.version !== 3 || typeof header.id !== "string" || !header.id ||
          typeof header.cwd !== "string" || await realpath(header.cwd).catch(() => undefined) !== canonicalCwd ||
          !Number.isFinite(Date.parse(header.timestamp))) continue;
      const ids = new Set<string>();
      let messages = 0;
      for (const entry of entries) {
        if (typeof entry.type !== "string" || typeof entry.id !== "string" || !entry.id || ids.has(entry.id) ||
            !(entry.parentId === null || ids.has(entry.parentId)) || !Number.isFinite(Date.parse(entry.timestamp))) throw Error("Invalid session entry");
        ids.add(entry.id);
        if (entry.type === "message") {
          const message = entry.message;
          if (message?.role === "bashExecution") {
            if (typeof message.command !== "string" || typeof message.output !== "string") throw Error("Invalid bash message");
          } else if (!["user", "assistant", "toolResult", "custom"].includes(message?.role) ||
              !(typeof message.content === "string" || Array.isArray(message.content))) throw Error("Invalid message");
          messages++;
        }
      }
      if (messages) candidates.push({ file, timestamp: Date.parse(header.timestamp) });
    } catch { /* Invalid/truncated files are not resumable conversations. */ }
  }
  return candidates.sort((a, b) => b.timestamp - a.timestamp || b.file.localeCompare(a.file))[0]?.file;
}

// Uses host Pi's declared dependency types; writes no dependency/config files into the package.
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
const repo = process.env.PI_CARD_SOURCE_DIR || resolve(import.meta.dirname, "..");
const pi = process.env.PI_TEST_RUNTIME || join(homedir(), ".local/lib/node_modules/@earendil-works/pi-coding-agent");
const typescript = process.env.TYPESCRIPT_DIR;
if (!typescript) throw new Error("Set TYPESCRIPT_DIR to an installed TypeScript package directory");
const temp = mkdtempSync(join(tmpdir(), "pi-card-types-"));
try {
  const config = join(temp, "tsconfig.json");
  const dependencies = join(pi, "node_modules");
  writeFileSync(config, JSON.stringify({ compilerOptions: {
    noEmit: true, strict: true, skipLibCheck: true, target: "ES2023", module: "ESNext", moduleResolution: "Bundler", allowImportingTsExtensions: true,
    types: ["node"], typeRoots: [join(dependencies, "@types"), join(typescript, "../@types")],
    paths: {
      "@earendil-works/pi-coding-agent": [join(pi, "dist/index.d.ts")],
      "@earendil-works/pi-ai": [join(dependencies, "@earendil-works/pi-ai/dist/compat.d.ts")],
      "@earendil-works/pi-tui": [join(dependencies, "@earendil-works/pi-tui/dist/index.d.ts")],
      "typebox": [join(dependencies, "typebox/build/index.d.mts")],
    },
  }, files: process.env.PI_CARD_TYPE_SCOPE === "all" ? [join(repo, "index.ts")] : [join(repo, "job-cards.ts")] }, null, 2));
  const result = spawnSync(process.execPath, [join(typescript, "bin/tsc"), "-p", config], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} finally { rmSync(temp, { recursive: true, force: true }); }

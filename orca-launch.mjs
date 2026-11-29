// Single-use launch authorization. Both actors compete for the SAME source path;
// neither a missing socket nor a missing permit is proof that Pi never started.
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LAUNCH_PROTOCOL = 1;
export function createLaunchPermit(dir) {
  writeFileSync(join(dir, "permit"), "", { flag: "wx", mode: 0o600 });
}
export function claimLaunchPermit(dir) {
  try { renameSync(join(dir, "permit"), join(dir, "claimed")); return true; }
  catch { return false; }
}
export function revokeLaunchPermit(dir) {
  try { renameSync(join(dir, "permit"), join(dir, "revoked")); }
  catch { /* Another actor may have claimed or already revoked it. */ }
  // Retain revocation evidence across a crash between rename and marker write.
  if (!existsSync(join(dir, "revoked"))) return false;
  writeFileSync(join(dir, "stopped"), "", { mode: 0o600 });
  return true;
}

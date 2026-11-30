import { access, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { revokeLaunchPermit, LAUNCH_PROTOCOL } from "./orca-launch.mjs";

/** Migration only: persisted pre-native workflow guards must not be discarded.
 * Never launches, adopts, signals or closes a resource. Not used by native Orca.
 */
export interface OrcaRecovery { dir: string; name: string; launchProtocol?: number; localBoot?: { machine: string; boot: string }; }
export async function orcaWorkerStopped(proof: OrcaRecovery): Promise<boolean> {
  if (await access(join(proof.dir, "stopped")).then(() => true, () => false)) return true;
  if (proof.launchProtocol === LAUNCH_PROTOCOL && revokeLaunchPermit(proof.dir)) return true;
  if (!proof.localBoot) return false;
  const [machine, boot] = await Promise.all(["/etc/machine-id", "/proc/sys/kernel/random/boot_id"].map(file =>
    readFile(file, "utf8").then(text => text.trim(), () => "")));
  return Boolean(/^[a-f0-9]{32}$/.test(machine) && /^[a-f0-9-]{36}$/.test(boot) &&
    createHash("sha256").update(`pi-subagents:${machine}`).digest("hex") === proof.localBoot.machine && boot !== proof.localBoot.boot);
}

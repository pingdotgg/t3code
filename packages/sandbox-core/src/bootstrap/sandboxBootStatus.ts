import { SANDBOX_BOOT_STATUS_PATH, SandboxBootPhase } from "@t3tools/contracts/sandbox";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export { SANDBOX_BOOT_STATUS_PATH };

const SandboxBootPhaseJson = Schema.fromJsonString(SandboxBootPhase);
export const encodeSandboxBootPhase = Schema.encodeSync(SandboxBootPhaseJson);
const decodeSandboxBootPhaseOption = Schema.decodeUnknownOption(SandboxBootPhaseJson);

export function decodeSandboxBootPhase(raw: string): SandboxBootPhase | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const decoded = decodeSandboxBootPhaseOption(trimmed);
  return Option.isSome(decoded) ? decoded.value : null;
}

/** Argv for Daytona exec to read the sandbox's boot phase without failing when absent. */
export function buildBootPhaseProbeArgv(
  statusPath: string = SANDBOX_BOOT_STATUS_PATH,
): readonly [string, ...string[]] {
  return ["sh", "-c", `cat "${statusPath}" 2>/dev/null || true`];
}

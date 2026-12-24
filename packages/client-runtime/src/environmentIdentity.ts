import {
  type EnvironmentMachineKind,
  type ExecutionEnvironmentDescriptor,
  ENVIRONMENT_NAME_MAX_LENGTH,
} from "@t3tools/contracts/environment";
import { mSource, msg, type M, type Msg } from "gt-i18n";

export const ENVIRONMENT_MACHINE_KIND_LABELS: Record<EnvironmentMachineKind, string | Msg> = {
  server: msg({ context: "machine type" })`Server`,
  cloud: msg("Cloud VM"),
  linux: msg("Linux/WSL"),
  desktop: msg({ context: "machine type" })`Desktop`,
  laptop: msg("Laptop"),
  "mac-mini": msg("Mini PC"),
  "mac-studio": msg("Workstation"),
};

interface EnvironmentIdentityAccess {
  /** Null while this device is not connected to the environment. */
  readonly environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> | null;
  readonly canWriteSettings: boolean;
}

const NO_PERMISSION = msg("Your session on this environment cannot change its settings.");

/** Why the environment can't be renamed from here, or null. */
export function environmentRenameLock(
  { environment, canWriteSettings }: EnvironmentIdentityAccess,
  resolve: M = mSource,
): string | null {
  if (environment === null) return resolve(msg("Connect to this environment to rename it."));
  if (environment.capabilities.environmentName !== true)
    return resolve(msg("Update T3 Code on this environment to rename it."));
  return canWriteSettings ? null : resolve(NO_PERMISSION);
}

/** Why the environment's icon can't be changed from here, or null. */
export function environmentIconLock(
  { environment, canWriteSettings }: EnvironmentIdentityAccess,
  resolve: M = mSource,
): string | null {
  if (environment === null) return resolve(msg("Connect to this environment to change its icon."));
  return canWriteSettings ? null : resolve(NO_PERMISSION);
}

/**
 * The name to save for what was typed, or null when it changes nothing. An empty name is valid: it
 * gives the environment its machine's name.
 */
export function environmentNameToSave(typed: string, currentLabel: string): string | null {
  const name = typed.trim().slice(0, ENVIRONMENT_NAME_MAX_LENGTH).trim();
  return name === currentLabel ? null : name;
}

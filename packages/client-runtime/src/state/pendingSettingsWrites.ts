import {
  globalIdleCompaction,
  idleCompactionPatch,
  type EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";

/**
 * A server save shown before its environment pushes the new settings back. It applies while in
 * flight, and after success only until that environment's settings change from `settledOver`.
 */
export interface PendingServerSettingsWrite {
  readonly save: object;
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
  readonly settledOver?: ServerSettings;
}

export interface PendingServerSettingsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: {
    readonly settings: ServerSettings;
  } | null;
}

const pendingServerSettingsWriteApplies = (
  write: PendingServerSettingsWrite,
  settings: ServerSettings | undefined,
): boolean =>
  settings !== undefined && (write.settledOver === undefined || write.settledOver === settings);

/** Replaces an in-flight write's staged patch when the serial queue replans it before sending. */
export function replacePendingServerSettingsWrite(
  writes: readonly PendingServerSettingsWrite[],
  target: Pick<PendingServerSettingsWrite, "save" | "environmentId">,
  patch: ServerSettingsPatch,
): readonly PendingServerSettingsWrite[] {
  let changed = false;
  const next = writes.map((write) => {
    if (
      write.save !== target.save ||
      write.environmentId !== target.environmentId ||
      write.settledOver !== undefined
    ) {
      return write;
    }
    changed = true;
    return { ...write, patch };
  });
  return changed ? next : writes;
}

/** Settles one environment's write: a failure or an already-pushed result drops it. */
export function settlePendingServerSettingsWrites(
  writes: readonly PendingServerSettingsWrite[],
  target: Pick<PendingServerSettingsWrite, "save" | "environmentId">,
  readSettings: (environmentId: EnvironmentId) => ServerSettings | undefined,
  saved?: ServerSettings,
): readonly PendingServerSettingsWrite[] {
  return writes.flatMap((write) => {
    const current = readSettings(write.environmentId);
    if (write.save !== target.save || write.environmentId !== target.environmentId) {
      return pendingServerSettingsWriteApplies(write, current) ? [write] : [];
    }
    if (saved === undefined || current === undefined || Equal.equals(current, saved)) return [];
    return [{ ...write, settledOver: current }];
  });
}

export function applyPendingServerSettingsWrites<T extends PendingServerSettingsEnvironment>(
  environments: readonly T[],
  writes: readonly PendingServerSettingsWrite[],
): readonly T[] {
  if (writes.length === 0) return environments;
  let changed = false;
  const next = environments.map((environment) => {
    const config = environment.serverConfig;
    if (config === null) return environment;
    const settings = writes.reduce(
      (current, write) =>
        write.environmentId === environment.environmentId &&
        pendingServerSettingsWriteApplies(write, config.settings)
          ? applyServerSettingsPatch(current, write.patch)
          : current,
      config.settings,
    );
    if (settings === config.settings) return environment;
    changed = true;
    // Legacy servers read `compactIdleThreads`, so project the mode back onto it.
    const { idleCompaction: _mode, ...legacy } = settings;
    const projected =
      config.settings.idleCompaction === undefined
        ? { ...legacy, ...idleCompactionPatch(config.settings, globalIdleCompaction(settings)) }
        : settings;
    return { ...environment, serverConfig: { ...config, settings: projected } };
  });
  return changed ? next : environments;
}

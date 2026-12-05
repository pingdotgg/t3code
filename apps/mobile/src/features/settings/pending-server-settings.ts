import {
  replacePendingServerSettingsWrite,
  settlePendingServerSettingsWrites,
  type PendingServerSettingsWrite,
} from "@t3tools/client-runtime/state/pending-settings-writes";
import type { EnvironmentId, ServerSettings, ServerSettingsPatch } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";

import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

export const pendingMobileSettingsWritesAtom = Atom.make<readonly PendingServerSettingsWrite[]>(
  [],
).pipe(Atom.keepAlive, Atom.withLabel("mobile-settings:pending-server-writes"));

export interface MobileSettingsWriteEntry {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

export interface MobileSettingsPersistResult {
  readonly _tag: "Success" | "Failure";
  readonly value?: ServerSettings;
}

const OWN_ECHO_LIMIT = 8;

function withTargetSettings(
  targets: readonly ScopedMobileSettingsTarget[],
  environmentId: EnvironmentId,
  settings: ServerSettings,
): readonly ScopedMobileSettingsTarget[] {
  return targets.map((target) =>
    target.environment.environmentId === environmentId
      ? {
          ...target,
          environment: {
            ...target.environment,
            serverConfig: { ...target.environment.serverConfig, settings },
          },
          ...resolveProjectSettings(settings, target.projectId),
        }
      : target,
  );
}

/**
 * Serializes server settings saves per environment and replans each queued save against the
 * latest authoritative settings (or previous save response) when its turn starts, so rapid
 * edits and project-override writes never clobber each other or need to lock controls.
 */
export function createMobileSettingsWriteQueue(options: {
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  readonly updatePendingWrites: (
    update: (
      writes: readonly PendingServerSettingsWrite[],
    ) => readonly PendingServerSettingsWrite[],
  ) => void;
}) {
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const responses = new Map<
    EnvironmentId,
    {
      readonly settings: ServerSettings;
      readonly copy: ServerSettings;
      readonly saved: readonly ServerSettings[];
    }
  >();

  const stage = (save: object, entries: readonly MobileSettingsWriteEntry[]) => {
    options.updatePendingWrites((writes) => [
      ...writes,
      ...entries.map(({ environmentId, patch }) => ({ save, environmentId, patch })),
    ]);
  };

  const settle = (save: object, environmentId: EnvironmentId, saved?: ServerSettings) => {
    options.updatePendingWrites((writes) =>
      settlePendingServerSettingsWrites(
        writes,
        { save, environmentId },
        (id) => options.readSettings(id) ?? undefined,
        saved,
      ),
    );
  };

  const enqueue = <TResult extends MobileSettingsPersistResult>(
    environmentId: EnvironmentId,
    save: object,
    planned: MobileSettingsWriteEntry,
    replan: (baseSettings: ServerSettings) => MobileSettingsWriteEntry | null,
    persist: (entry: MobileSettingsWriteEntry) => Promise<TResult>,
  ): Promise<{ readonly environmentId: EnvironmentId; readonly result: TResult }> => {
    const execute = async () => {
      const copy = options.readSettings(environmentId);
      const response = responses.get(environmentId);
      // A copy equal to one of our earlier responses is a delayed echo, older than the latest.
      const isOwnEcho = (settings: ServerSettings) =>
        response?.saved.some((saved) => Equal.equals(saved, settings)) === true;
      const continues =
        copy !== null && response !== undefined && (response.copy === copy || isOwnEcho(copy));
      const baseSettings = continues ? response.settings : copy;
      const replanned = (baseSettings === null ? null : replan(baseSettings)) ?? planned;
      if (JSON.stringify(replanned.patch) !== JSON.stringify(planned.patch)) {
        options.updatePendingWrites((writes) =>
          replacePendingServerSettingsWrite(writes, { save, environmentId }, replanned.patch),
        );
      }
      let result: TResult;
      try {
        result = await persist(replanned);
      } catch (error) {
        settle(save, environmentId);
        throw error;
      }
      const saved = result._tag === "Success" ? result.value : undefined;
      const savedCopy = options.readSettings(environmentId);
      if (saved !== undefined && savedCopy !== null) {
        // A changed copy may be a newer remote push or the delayed echo of our previous save.
        if (
          savedCopy === copy ||
          Equal.equals(savedCopy, baseSettings) ||
          Equal.equals(savedCopy, saved) ||
          isOwnEcho(savedCopy)
        ) {
          responses.set(environmentId, {
            settings: saved,
            copy: savedCopy,
            saved: [...(continues ? response.saved : []), saved].slice(-OWN_ECHO_LIMIT),
          });
        } else {
          responses.delete(environmentId);
        }
      }
      settle(save, environmentId, saved);
      return { environmentId, result };
    };
    const previous = queues.get(environmentId);
    const job = previous === undefined ? execute() : previous.then(execute);
    const clearIfTail = () => {
      if (queues.get(environmentId) === tail) queues.delete(environmentId);
    };
    const tail = job.then(clearIfTail, clearIfTail);
    queues.set(environmentId, tail);
    return job;
  };

  const run = async <TResult extends MobileSettingsPersistResult>(
    targets: readonly ScopedMobileSettingsTarget[],
    planWrites: (
      targets: readonly ScopedMobileSettingsTarget[],
    ) => readonly MobileSettingsWriteEntry[],
    persist: (entry: MobileSettingsWriteEntry) => Promise<TResult>,
  ): Promise<readonly { readonly environmentId: EnvironmentId; readonly result: TResult }[]> => {
    const initial = planWrites(targets);
    if (initial.length === 0) return [];
    const save = {};
    stage(save, initial);
    return Promise.all(
      initial.map((planned) =>
        enqueue(
          planned.environmentId,
          save,
          planned,
          (baseSettings) =>
            planWrites(withTargetSettings(targets, planned.environmentId, baseSettings)).find(
              (entry) => entry.environmentId === planned.environmentId,
            ) ?? null,
          persist,
        ),
      ),
    );
  };

  const runDirect = async <TResult extends MobileSettingsPersistResult>(
    environmentId: EnvironmentId,
    patch: ServerSettingsPatch,
    persist: (entry: MobileSettingsWriteEntry) => Promise<TResult>,
  ): Promise<TResult> => {
    const save = {};
    const planned: MobileSettingsWriteEntry = { environmentId, patch };
    stage(save, [planned]);
    const { result } = await enqueue(environmentId, save, planned, () => planned, persist);
    return result;
  };

  const reset = () => {
    queues.clear();
    responses.clear();
  };

  return { run, runDirect, reset };
}

import type {
  LabServantEnabledSnapshot,
  LabServantSnapshot,
  LabServantUpdate,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

const mergeById = <T extends { readonly id: string }>(
  current: ReadonlyArray<T>,
  changed: ReadonlyArray<T> | undefined,
  removed: ReadonlyArray<string> | undefined,
): ReadonlyArray<T> => {
  if (changed === undefined && removed === undefined) return current;
  const gone = new Set(removed);
  const byId = new Map((changed ?? []).map((item) => [item.id, item]));
  const kept = current
    .filter((item) => !gone.has(item.id))
    .map((item) => {
      const next = byId.get(item.id);
      byId.delete(item.id);
      return next ?? item;
    });
  return [...kept, ...byId.values()];
};

/** Folds one live update into the snapshot. `jobFinished` leaves it as is. */
export function applyLabServantUpdate(
  snapshot: LabServantSnapshot | undefined,
  update: LabServantUpdate,
): LabServantSnapshot | undefined {
  if (update._tag === "snapshot") return update.snapshot;
  if (update._tag === "jobFinished" || snapshot === undefined || !snapshot.enabled) return snapshot;
  return {
    ...snapshot,
    environments: mergeById(
      snapshot.environments,
      update.environments,
      update.removedEnvironmentIds,
    ),
    jobs: mergeById(snapshot.jobs, update.jobs, update.removedJobIds),
    ...(update.source === undefined ? {} : { source: update.source }),
    ...(update.capabilities === undefined ? {} : { capabilities: update.capabilities }),
    ...(update.configured === undefined ? {} : { configured: update.configured }),
    ...(update.importNeeded === undefined ? {} : { importNeeded: update.importNeeded }),
  } satisfies LabServantEnabledSnapshot;
}

const trimSlash = (value: string) => (value.length > 1 ? value.replace(/\/+$/, "") : value);

/** The environment id, or `"source"`, whose checkout is `workspaceRoot`; null otherwise. */
export function labservantTargetFor(
  snapshot: LabServantSnapshot | null,
  workspaceRoot: string | null,
): string | null {
  if (snapshot === null || !snapshot.enabled || workspaceRoot === null) return null;
  const root = trimSlash(workspaceRoot);
  if (snapshot.source.path !== "" && trimSlash(snapshot.source.path) === root) return "source";
  return snapshot.environments.find((env) => trimSlash(env.path) === root)?.id ?? null;
}

/**
 * The target alone, derived from the live snapshot. The registry skips notifying when a derived
 * value is unchanged, so readers re-render only when the target does, not on every update.
 */
export const labservantTargetAtom = (
  live: Atom.Atom<AsyncResult.AsyncResult<LabServantSnapshot, unknown>>,
  workspaceRoot: string,
): Atom.Atom<string | null> =>
  Atom.make((get) =>
    labservantTargetFor(
      AsyncResult.getOrElse(get(live), () => null),
      workspaceRoot,
    ),
  );

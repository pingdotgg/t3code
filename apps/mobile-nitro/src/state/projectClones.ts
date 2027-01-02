import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { whenLaunchSettled } from "../platform/startupTrace.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { sourceControlEnvironment } from "./sourceControl.ts";

/** `pending` until the clone stream loads, so a project mid-clone never briefly reads as ready. */
export type ProjectCloneState = ProjectCloneSnapshot | "pending" | null;

const projectCloneFamily = Atom.family((key: string) => {
  const ref = parseScopedProjectKey(key);
  return Atom.make((get): ProjectCloneState => {
    if (ref === null || get(serverEnvironment.configValueAtom(ref.environmentId)) === null) {
      return null;
    }
    const result = get(
      sourceControlEnvironment.projectClones({ environmentId: ref.environmentId, input: {} }),
    );
    // A failed stream leaves the server's own guards to refuse a start, as apps/mobile does.
    if (result._tag === "Failure") return null;
    const clones = AsyncResult.getOrElse(result, () => null);
    if (clones === null) return "pending";
    return clones.find((clone) => clone.projectId === ref.projectId) ?? null;
  }).pipe(Atom.withLabel(`nitro:project-clone:${key}`));
});

const NO_CLONE = Atom.make<ProjectCloneState>(null).pipe(
  Atom.withLabel("nitro:project-clone:none"),
);

/** The project's clone while the server still tracks one: running, failed, cancelled or done. */
export function projectCloneAtom(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
): Atom.Atom<ProjectCloneState> {
  return environmentId === null || projectId === null
    ? NO_CLONE
    : projectCloneFamily(scopedProjectKey({ environmentId, projectId }));
}

const NO_CLONES: ReadonlyArray<ProjectCloneSnapshot> = [];
const launchSettledAtom = Atom.make(Effect.promise(whenLaunchSettled)).pipe(Atom.keepAlive);

/** For project icons, which Home shows. A launch does not ask every machine for its clones first. */
export const projectCloneListAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProjectCloneSnapshot> => {
    if (!AsyncResult.isSuccess(get(launchSettledAtom))) return NO_CLONES;
    if (get(serverEnvironment.configValueAtom(environmentId)) === null) return NO_CLONES;
    return AsyncResult.getOrElse(
      get(sourceControlEnvironment.projectClones({ environmentId, input: {} })),
      () => NO_CLONES,
    );
  }).pipe(Atom.withLabel(`nitro:project-clone-list:${environmentId}`)),
);

/** Start times of the clones the environment lists now, so a reused project's earlier attempt is not taken for a new one. */
export function listedCloneStarts(environmentId: EnvironmentId): ReadonlySet<string> {
  const result = appAtomRegistry.get(
    sourceControlEnvironment.projectClones({ environmentId, input: {} }),
  );
  return new Set(AsyncResult.getOrElse(result, () => []).map((clone) => clone.startedAt));
}

/** Resolves with the project's clone once it stops running, or null after five minutes. */
export function waitForProjectClone(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  earlierStarts: ReadonlySet<string>,
): Promise<ProjectCloneSnapshot | null> {
  return new Promise((resolve) => {
    const atom = projectCloneAtom(environmentId, projectId);
    const done = (state: ProjectCloneState): state is ProjectCloneSnapshot =>
      state !== null &&
      state !== "pending" &&
      state.phase !== "running" &&
      !earlierStarts.has(state.startedAt);
    const current = appAtomRegistry.get(atom);
    if (done(current)) {
      resolve(current);
      return;
    }
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(null);
    }, 300_000);
    const unsubscribe = appAtomRegistry.subscribe(atom, (next) => {
      if (!done(next)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(next);
    });
  });
}

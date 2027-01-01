import { useAtomValue } from "@effect/atom-react";
import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { whenLaunchQuietOnScreen } from "../lib/launchSettled";
import { appAtomRegistry } from "./atom-registry";
import { serverEnvironment } from "./server";
import { sourceControlEnvironment } from "./sourceControl";

/** pending means the clone stream has not loaded; treating it as absent would briefly enable Start. */
export type ProjectCloneState = ProjectCloneSnapshot | "pending" | null;

const EMPTY_CLONES: ReadonlyArray<ProjectCloneSnapshot> = [];
const EMPTY_CLONE_ATOM = Atom.make<ProjectCloneState>(null).pipe(
  Atom.withLabel("mobile-project-clone:empty"),
);

const environmentProjectClonesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProjectCloneSnapshot> | "pending" => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (!config) return EMPTY_CLONES;
    const result = get(sourceControlEnvironment.projectClones({ environmentId, input: {} }));
    // On subscription failure, let server dispatch guards decide rather than blocking Start until reconnect.
    if (result._tag === "Failure") return EMPTY_CLONES;
    return AsyncResult.getOrElse(result, () => "pending" as const);
  }).pipe(Atom.withLabel(`mobile-project-clones:${environmentId}`)),
);

const launchQuietAtom = Atom.make(Effect.promise(whenLaunchQuietOnScreen)).pipe(Atom.keepAlive);

/** For project icons, which Home shows. A launch does not ask every machine for its clones first. */
export const environmentProjectCloneListAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProjectCloneSnapshot> => {
    if (!AsyncResult.isSuccess(get(launchQuietAtom))) return EMPTY_CLONES;
    const clones = get(environmentProjectClonesAtom(environmentId));
    return clones === "pending" ? EMPTY_CLONES : clones;
  }).pipe(Atom.withLabel(`mobile-project-clone-list:${environmentId}`)),
);

const projectCloneAtom = Atom.family((key: string) => {
  const ref = parseScopedProjectKey(key);
  return Atom.make((get): ProjectCloneState => {
    if (ref === null) return null;
    const clones = get(environmentProjectClonesAtom(ref.environmentId));
    if (clones === "pending") return "pending";
    return clones.find((clone) => clone.projectId === ref.projectId) ?? null;
  }).pipe(Atom.withLabel(`mobile-project-clone:${key}`));
});

export function useProjectClone(ref: ScopedProjectRef | null): ProjectCloneState {
  return useAtomValue(ref === null ? EMPTY_CLONE_ATOM : projectCloneAtom(scopedProjectKey(ref)));
}

export function waitForHandoffClone(environmentId: EnvironmentId, projectId: ProjectId) {
  const atom = sourceControlEnvironment.projectClones({ environmentId, input: {} });
  return new Promise<ProjectCloneSnapshot | null>((resolve) => {
    let unsubscribe: (() => void) | undefined;
    let settled = false;
    const read = () => appAtomRegistry.get(atom);
    // The start reply follows server registration, but the cached stream value can predate it.
    const cached = read();
    appAtomRegistry.refresh(atom);
    const check = (result: ReturnType<typeof read>) => {
      if (settled || result === cached || result.waiting || result._tag === "Initial") return;
      const clone =
        result._tag === "Success"
          ? result.value.find((candidate) => candidate.projectId === projectId)
          : undefined;
      if (clone?.phase === "running") return;
      settled = true;
      unsubscribe?.();
      resolve(clone ?? null);
    };
    unsubscribe = appAtomRegistry.subscribe(atom, check);
    if (settled) unsubscribe();
    else check(read());
  });
}

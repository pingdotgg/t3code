import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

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

import { useAtomValue } from "@effect/atom-react";
import { createProjectHasThreadsAtom } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadShells, olderSettledThreads } from "./threads";

const projectHasThreadsAtom = createProjectHasThreadsAtom({
  threadRefsByProject: environmentThreadShells.environmentThreadRefsByProjectAtom,
  olderSettled: olderSettledThreads.withAllDelegatedAtom,
});

const NO_PROJECT_HAS_THREADS = Atom.make(false).pipe(
  Atom.withLabel("mobile:project-has-threads:none"),
);

export function useProjectHasThreads(
  project: { readonly environmentId: EnvironmentId; readonly id: ProjectId } | null,
): boolean {
  return useAtomValue(
    project === null
      ? NO_PROJECT_HAS_THREADS
      : projectHasThreadsAtom({ environmentId: project.environmentId, projectId: project.id }),
  );
}

import { createProjectContextAtoms } from "@t3tools/client-runtime/state/project-context";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

export const projectContextEnvironment = createProjectContextAtoms(connectionAtomRuntime);

export function useProjectContextSnapshot(
  target: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null,
) {
  const resolve = useMessages();
  const atom =
    target === null
      ? null
      : projectContextEnvironment.get({
          environmentId: target.environmentId,
          input: { projectId: target.projectId },
        });
  return useEnvironmentQuery(atom, resolve);
}

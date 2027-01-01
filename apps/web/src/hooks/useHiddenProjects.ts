import { useAtomValue } from "@effect/atom-react";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveHiddenProjectRefs } from "../sidebarProjectGrouping";
import { readProjects, useProjects } from "../state/entities";
import { hiddenProjectKeysAtom } from "../state/server";
import type { Project } from "../types";
import { getClientSettings, useClientSettings } from "./useSettings";

/** `environmentId:projectId` of the projects hidden in the primary environment. */
export function useHiddenProjectRefs(): ReadonlySet<string> {
  const projects = useProjects();
  const settings = useClientSettings(selectProjectGroupingSettings);
  const hiddenProjectKeys = useAtomValue(hiddenProjectKeysAtom);
  return resolveHiddenProjectRefs({ projects, settings, hiddenProjectKeys });
}

export function readHiddenProjectRefs(): ReadonlySet<string> {
  return resolveHiddenProjectRefs({
    projects: readProjects(),
    settings: selectProjectGroupingSettings(getClientSettings()),
    hiddenProjectKeys: appAtomRegistry.get(hiddenProjectKeysAtom),
  });
}

/** Projects a new thread may land in without the user picking one. */
export function withoutHiddenProjects(
  projects: ReadonlyArray<Project>,
  hiddenProjectRefs: ReadonlySet<string>,
): ReadonlyArray<Project> {
  return hiddenProjectRefs.size === 0
    ? projects
    : projects.filter(
        (project) => !hiddenProjectRefs.has(`${project.environmentId}:${project.id}`),
      );
}

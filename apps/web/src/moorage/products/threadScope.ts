import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useEffect } from "react";

import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useUiStateStore } from "~/uiStateStore";
import type { ProjectEntry } from "./data";
import { ALL_SCOPE, rememberProject } from "./store";

/**
 * Choosing a Project narrows T3 Code's thread list to that Project's checkout, through the
 * sidebar's own project filter, so threads and Work show the same Project.
 */
export function useThreadsFollowProject(
  project: ProjectEntry | null,
  local: EnvironmentProject | undefined,
) {
  const slug = project?.slug ?? ALL_SCOPE;
  const groups = useSidebarProjectGroups();
  const projectKey = local
    ? groups.find((group) =>
        group.memberProjects.some(
          (member) => member.id === local.id && member.environmentId === local.environmentId,
        ),
      )?.projectKey
    : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps T3 Code's sidebar filter on the chosen Project
  useEffect(() => {
    rememberProject(slug);
    useUiStateStore.getState().setSidebarProjectScopeKeys(projectKey ? [projectKey] : []);
  }, [slug, projectKey]);
}

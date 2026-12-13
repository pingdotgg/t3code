import { buildHomeProjectScopes } from "@t3tools/client-runtime/state/home-project-scopes";
import { deriveProjectSortKeys } from "@t3tools/client-runtime/state/project-grouping";
import { useMemo } from "react";

import { useProjects } from "../../state/entities";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { useThreadListV2ShelfPreferences } from "./use-thread-list-v2-shelf-preferences";

/** Each project's sort key while the thread list sorts by project, else null. */
export function useProjectSortKeys(): ReadonlyMap<string, string> | null {
  const { sortThreadsByProject, boringSidebarEnabled } = useThreadListV2ShelfPreferences();
  const projects = useProjects();
  const { sidebarProjectGroupingMode } = useMobileProjectGroupingSettings();
  const enabled = sortThreadsByProject && !boringSidebarEnabled;
  return useMemo(
    () =>
      enabled
        ? deriveProjectSortKeys(
            buildHomeProjectScopes({
              projects,
              environmentId: null,
              projectGroupingMode: sidebarProjectGroupingMode,
            }),
          )
        : null,
    [enabled, projects, sidebarProjectGroupingMode],
  );
}

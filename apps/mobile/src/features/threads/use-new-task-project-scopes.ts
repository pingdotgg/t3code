import { useMessages } from "gt-react-native";

import { useProjects, useThreadShells } from "../../state/entities";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { buildHomeProjectScopes, sortHomeProjectScopes } from "../home/homeThreadList";

/** The projects a new task can start in, the last used first. */
export function useNewTaskProjectScopes() {
  const projects = useProjects();
  const threads = useThreadShells();
  const messages = useMessages();
  const { sidebarProjectGroupingMode } = useMobileProjectGroupingSettings();
  return sortHomeProjectScopes({
    scopes: buildHomeProjectScopes(
      { projects, environmentId: null, projectGroupingMode: sidebarProjectGroupingMode },
      messages,
    ),
    threads,
    pendingTasks: [],
    projectSortOrder: "updated_at",
  });
}

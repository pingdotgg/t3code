import { useMessages } from "gt-react-native";

import { useProjects, useThreadShells } from "../../state/entities";
import {
  useMobileProjectGroupingSettings,
  useMobileProjectSortOrder,
} from "../../state/project-grouping";
import { buildHomeProjectScopes, sortHomeProjectScopes } from "../home/homeThreadList";

/** The projects a new task can start in, in the order General sets. */
export function useNewTaskProjectScopes() {
  const projects = useProjects();
  const threads = useThreadShells();
  const messages = useMessages();
  const projectSortOrder = useMobileProjectSortOrder();
  const { sidebarProjectGroupingMode } = useMobileProjectGroupingSettings();
  return sortHomeProjectScopes({
    scopes: buildHomeProjectScopes(
      { projects, environmentId: null, projectGroupingMode: sidebarProjectGroupingMode },
      messages,
    ),
    threads,
    pendingTasks: [],
    projectSortOrder,
  });
}

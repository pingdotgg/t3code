import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { useProjects } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";
import type { ProjectEntry } from "./data";
import { ALL_SCOPE, findProject, rememberProject } from "./store";

function folderName(path: string) {
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop()
      ?.toLowerCase() ?? ""
  );
}

export function isCheckoutOf(
  project: ProjectEntry,
  local: { workspaceRoot: string; title: string },
) {
  return (
    project.matches.includes(folderName(local.workspaceRoot)) ||
    project.matches.includes(local.title.toLowerCase())
  );
}

/**
 * Makes a Project the app's scope without leaving the page: it becomes the Project Work opens,
 * and T3 Code's thread list narrows to its checkout through the sidebar's own project filter.
 */
export function useScopeToProject() {
  const projects = useProjects();
  const groups = useSidebarProjectGroups();
  return (slug: string) => {
    const project = findProject(slug);
    if (!project && slug !== ALL_SCOPE) return;
    rememberProject(slug);
    if (!project) {
      useUiStateStore.getState().setSidebarProjectScopeKeys([]);
      return;
    }
    const local = projects.find(
      (candidate) => !candidate.isScratch && isCheckoutOf(project, candidate),
    );
    const key = local
      ? groups.find((group) =>
          group.memberProjects.some(
            (member) => member.id === local.id && member.environmentId === local.environmentId,
          ),
        )?.projectKey
      : undefined;
    // A Project with no checkout here has no threads to show, so the filter is cleared rather than
    // left on the Project chosen before.
    useUiStateStore.getState().setSidebarProjectScopeKeys(key ? [key] : []);
  };
}

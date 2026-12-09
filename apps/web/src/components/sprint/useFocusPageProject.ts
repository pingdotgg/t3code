import { useProjects } from "../../state/entities";
import {
  chooseSprintProject,
  focusPageRoute,
  type FocusPageSearch,
  type SprintProject,
} from "../sidebar/mySprint.logic";
import { useSprintProjectStore } from "../sidebar/sprintProjectStore";

/**
 * The project a My sprint or Daily page shows: the one its URL names, else the sidebar's, else
 * the only Azure DevOps project there is.
 */
export function useFocusPageProject(search: FocusPageSearch): SprintProject | null {
  const projects = useProjects();
  const sidebarProject = useSprintProjectStore((state) => state.project);
  const route = focusPageRoute(search) ?? sidebarProject ?? undefined;
  return chooseSprintProject(projects, route === undefined ? {} : { route });
}

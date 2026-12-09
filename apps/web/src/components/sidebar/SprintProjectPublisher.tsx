import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

import { useProjects } from "../../state/entities";
import { registerCommands } from "../../shortcuts/dispatcher";
import { chooseSprintProject, sprintProjectHints, type SprintProjectHints } from "./mySprint.logic";
import { publishSprintProject } from "./sprintProjectStore";
import { useAppPageNavigation } from "./useAppPageNavigation";

/**
 * Picks the Azure DevOps project My sprint and Daily follow, from the open thread or the list's
 * scope (or a focus page's own project), and publishes it for the rail, which sees neither.
 * While a project is picked, the standup shortcut opens its Daily page in standup mode.
 * Renders nothing; the sidebar mounts it, and an offcanvas sidebar stays mounted while hidden.
 */
export function SprintProjectPublisher(props: SprintProjectHints) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const search = useRouterState({ select: (state) => state.location.search });
  const project = chooseSprintProject(
    useProjects(),
    sprintProjectHints(pathname, search as Record<string, unknown>, props),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the rail sits outside the sidebar and shows My sprint and Daily for this project
  useEffect(() => publishSprintProject(project), [project]);
  const openDaily = useAppPageNavigation().openDaily;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the standup shortcut for as long as a project is picked
  useEffect(
    () =>
      project === null
        ? undefined
        : registerCommands({
            "sidebar.standup": () => {
              openDaily(project, { standup: true });
              return true;
            },
          }),
    [openDaily, project],
  );
  return null;
}

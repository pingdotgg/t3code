import { create } from "zustand";

import type { SprintProject } from "./mySprint.logic";

/**
 * The project My sprint and Daily follow, for the rail. `SprintProjectPublisher`, mounted in the
 * sidebar, picks it from the open thread or the list's scope, which the rail cannot see; an
 * offcanvas sidebar stays mounted while collapsed, so this stays current behind the rail.
 */
export const useSprintProjectStore = create<{ readonly project: SprintProject | null }>(() => ({
  project: null,
}));

export function publishSprintProject(project: SprintProject | null) {
  const current = useSprintProjectStore.getState().project;
  const same =
    current?.environmentId === project?.environmentId &&
    current?.projectId === project?.projectId &&
    current?.title === project?.title;
  if (!same) useSprintProjectStore.setState({ project });
}

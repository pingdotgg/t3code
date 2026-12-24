import { useAtomValue } from "@effect/atom-react";
import {
  homeProjectGroupOrder,
  type HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";
import {
  sameProjectGroupOrder,
  sortProjectsByGroupOrder,
} from "@t3tools/client-runtime/state/project-grouping";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";

import {
  useMobileProjectGroupingSettings,
  useMobileProjectSortOrder,
} from "../../state/project-grouping";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";

// Thread shells change on every agent tick, but the sidebar order they decide rarely does. The
// equality check keeps screens that list projects from re-rendering on each tick.
const sidebarProjectOrderFamily = Atom.family(
  (key: `${SidebarProjectGroupingMode}:${HomeProjectSortOrder}`) => {
    const [projectGroupingMode, projectSortOrder] = key.split(":") as [
      SidebarProjectGroupingMode,
      HomeProjectSortOrder,
    ];
    return Atom.make((get) =>
      homeProjectGroupOrder({
        projects: get(environmentProjects.projectsAtom),
        threads: get(environmentThreadShells.threadShellsAtom),
        projectGroupingMode,
        projectSortOrder,
      }),
    ).pipe(Atom.withEquality(sameProjectGroupOrder));
  },
);

export function useProjectsInSidebarOrder<Project extends { id: string; environmentId: string }>(
  projects: readonly Project[],
) {
  const projectSortOrder = useMobileProjectSortOrder();
  const { sidebarProjectGroupingMode } = useMobileProjectGroupingSettings();
  const scopes = useAtomValue(
    sidebarProjectOrderFamily(`${sidebarProjectGroupingMode}:${projectSortOrder}`),
  );
  return sortProjectsByGroupOrder(projects, scopes);
}

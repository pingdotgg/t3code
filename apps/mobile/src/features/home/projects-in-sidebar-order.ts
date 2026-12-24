import { useAtomValue } from "@effect/atom-react";
import {
  homeProjectGroupOrder,
  type HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";
import {
  sameProjectGroupOrder,
  sortProjectsByGroupOrder,
} from "@t3tools/client-runtime/state/project-grouping";
import * as Atom from "effect/reactivity/Atom";

import { mobileProjectGroupingAtom, useMobileProjectSortOrder } from "../../state/project-grouping";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";

// Thread shells change on every agent tick, but the sidebar order they decide rarely does. The
// equality check keeps screens that list projects from re-rendering on each tick.
const sidebarProjectOrderFamily = Atom.family((projectSortOrder: HomeProjectSortOrder) =>
  Atom.make((get) =>
    homeProjectGroupOrder({
      projects: get(environmentProjects.projectsAtom),
      threads: get(environmentThreadShells.threadShellsAtom),
      projectGrouping: get(mobileProjectGroupingAtom),
      projectSortOrder,
    }),
  ).pipe(
    Atom.withEquality(sameProjectGroupOrder),
    Atom.withLabel(`mobile:sidebar-project-order:${projectSortOrder}`),
  ),
);

export function useProjectsInSidebarOrder<Project extends { id: string; environmentId: string }>(
  projects: readonly Project[],
) {
  return sortProjectsByGroupOrder(
    projects,
    useAtomValue(sidebarProjectOrderFamily(useMobileProjectSortOrder())),
  );
}

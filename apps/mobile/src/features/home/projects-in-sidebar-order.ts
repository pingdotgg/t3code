import { useAtomValue } from "@effect/atom-react";
import { homeProjectGroupOrder } from "@t3tools/client-runtime/state/home-project-scopes";
import {
  sameProjectGroupOrder,
  sortProjectsByGroupOrder,
} from "@t3tools/client-runtime/state/project-grouping";
import { isBotThreadId, type SidebarProjectGroupingMode } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";

// Thread shells change on every agent tick, but the sidebar order they decide rarely does. The
// equality check keeps screens that list projects from re-rendering on each tick.
const sidebarProjectOrderFamily = Atom.family((mode: SidebarProjectGroupingMode) =>
  Atom.make((get) =>
    homeProjectGroupOrder({
      projects: get(environmentProjects.projectsAtom),
      // The bot talks all day; its activity must not lift No project above real work.
      threads: get(environmentThreadShells.threadShellsAtom).filter(
        (thread) => !isBotThreadId(thread.id),
      ),
      projectGroupingMode: mode,
    }),
  ).pipe(Atom.withEquality(sameProjectGroupOrder)),
);

export function useProjectsInSidebarOrder<Project extends { id: string; environmentId: string }>(
  projects: readonly Project[],
) {
  const { sidebarProjectGroupingMode } = useMobileProjectGroupingSettings();
  const scopes = useAtomValue(sidebarProjectOrderFamily(sidebarProjectGroupingMode));
  return sortProjectsByGroupOrder(projects, scopes);
}

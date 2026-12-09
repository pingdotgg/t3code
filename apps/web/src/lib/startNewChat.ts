import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";

import { openCommandPalette } from "../commandPaletteBus";
import {
  resolveScopedNewThreadProjectRef,
  shouldCreateNewThreadInCurrentProject,
} from "../components/Sidebar.logic";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScopeKeys,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { readProjects } from "../state/entities";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { type ChatThreadActionContext, startNewThreadFromContext } from "./chatThreadActions";

/** The project groups as the sidebar groups them, read now, for choosing where a chat starts. */
export function readSidebarProjectGroups(): SidebarProjectSnapshot[] {
  return buildSidebarProjectSnapshots({
    projects: readProjects(),
    groupScratchProjects: true,
    settings: selectProjectGroupingSettings(getClientSettings()),
    primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
    resolveEnvironmentLabel: () => null,
  });
}

/** Starts a thread in the current context's project, or opens the picker when it names none. */
export function startNewThreadOrPick(context: ChatThreadActionContext): void {
  // With no current or open project, such as when every project is archived, pick one.
  void startNewThreadFromContext(context).then((started) => {
    if (!started) openCommandPalette({ open: "new-thread-in" });
  });
}

/**
 * New chat as the sidebar's New button starts it. A sidebar scoped to one project starts there;
 * several open projects open the "New thread in" picker; otherwise the current context decides.
 * `scopeKeys` is the sidebar's project scope; pass none to ignore it, as the `chat.new` key does.
 */
export function startNewChat(
  context: ChatThreadActionContext,
  input: {
    readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
    readonly scopeKeys: ReadonlyArray<string>;
  },
): void {
  const pickable = pickableProjectGroups(input.groups);
  const scopeKeys = resolveSidebarProjectScopeKeys({
    groups: input.groups,
    keys: input.scopeKeys,
    settings: selectProjectGroupingSettings(getClientSettings()),
  });
  const scopedRef = resolveScopedNewThreadProjectRef({
    shiftKey: false,
    scopedProjectGroups: pickable.filter((group) => scopeKeys.includes(group.projectKey)),
    viewed: context.activeThread ?? context.activeDraftThread,
  });
  if (scopedRef) {
    void context.handleNewThread(scopedRef);
    return;
  }
  if (shouldCreateNewThreadInCurrentProject(false, pickable.length, input.groups.length)) {
    startNewThreadOrPick(context);
    return;
  }
  openCommandPalette({ open: "new-thread-in" });
}

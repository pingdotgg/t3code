import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { isBotThreadId } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AnyRouter } from "@tanstack/react-router";

import { hasPendingKeys } from "./components/chat/pendingKeys";
import { countPreparingComposerImages } from "./components/chat/preparingComposerImages";
import { sortScopedProjectsForSidebar } from "./components/Sidebar.logic";
import { composerDraftHasUserContent, useComposerDraftStore } from "./composerDraftStore";
import { getClientSettings } from "./hooks/useSettings";
import { readNewThreadProject } from "./lib/newThreadProject";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readProjects, readThreadShell, readVisibleThreadShells } from "./state/entities";
import { readEnvironment, readPrimaryEnvironmentId } from "./state/environments";
import { environmentSummaries } from "./state/presentation";
import { resolveThreadRouteTarget } from "./threadRoutes";

/** The project whose draft the home page opens. */
export function pickHomeProject(input: {
  projects: ReadonlyArray<EnvironmentProject>;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  primary: {
    readonly environmentId: EnvironmentId;
    readonly connection: { readonly phase: string };
  } | null;
}): EnvironmentProject | null {
  const recentProjects = sortScopedProjectsForSidebar(
    // Bot workspaces and conversations live in the Bots section, never the code home page.
    input.projects.filter((project) => project.archivedAt == null && !project.isBots),
    input.threads.filter((thread) => !isBotThreadId(thread.id)),
    "updated_at",
  );
  const phase = input.primary?.connection.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  // Keep the primary's cached projects usable while it connects. If every
  // machine is offline, preserve the existing recency order.
  const availableProject = recentProjects.find(
    (project) =>
      input.connectedEnvironmentIds.includes(project.environmentId) ||
      (starting && project.environmentId === input.primary?.environmentId),
  );
  return availableProject ?? recentProjects[0] ?? null;
}

/** Whether the open page is the empty draft that the home page would open. */
export function isHomeDraftOpen(router: AnyRouter): boolean {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (target?.kind !== "draft") return false;
  const primaryId = readPrimaryEnvironmentId();
  const homeProject = pickHomeProject({
    projects: readProjects(),
    threads: readVisibleThreadShells(),
    connectedEnvironmentIds: appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
    primary: primaryId === null ? null : readEnvironment(primaryId),
  });
  if (homeProject === null) return false;
  const project = readNewThreadProject(homeProject);
  const { getComposerDraft, getDraftSessionByLogicalProjectKey } = useComposerDraftStore.getState();
  const draft = getDraftSessionByLogicalProjectKey(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
  );
  return (
    draft?.draftId === target.draftId &&
    // Grouped checkouts share a draft, and home moves it to the project it picked.
    draft.environmentId === project.environmentId &&
    draft.projectId === project.id &&
    draft.promotedTo == null &&
    readThreadShell(scopeThreadRef(draft.environmentId, draft.threadId)) === null &&
    !hasPendingKeys(target.draftId) &&
    countPreparingComposerImages(target.draftId) === 0 &&
    !composerDraftHasUserContent(getComposerDraft(target.draftId))
  );
}

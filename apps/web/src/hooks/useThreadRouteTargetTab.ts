import { useAtomValue } from "@effect/atom-react";
import {
  threadListTabProjectKeys,
  type ThreadListTab,
} from "@t3tools/client-runtime/state/thread-list";

import { useComposerDraftStore } from "../composerDraftStore";
import {
  useAllEnvironmentProjectSnapshotsReady,
  useProjects,
  useQuietThreadShell,
} from "../state/entities";
import { environmentProjects } from "../state/projects";
import type { ThreadRouteTarget } from "../threadRoutes";

/**
 * The thread list tab that lists the page: No project for a thread or draft in a scratch project.
 * Null until its project and every project's config have loaded, since a scratch project reads as
 * a regular one before its config arrives.
 */
export function useThreadRouteTargetTab(target: ThreadRouteTarget | null): ThreadListTab | null {
  const shell = useQuietThreadShell(target?.kind === "server" ? target.threadRef : null);
  const draft = useComposerDraftStore((store) =>
    target === null
      ? null
      : target.kind === "draft"
        ? store.getDraftSession(target.draftId)
        : store.getDraftThreadByRef(target.threadRef),
  );
  const projects = useProjects();
  const snapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const configsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  const owner = shell ?? draft;
  if (owner === null || !snapshotsReady || !configsReady) return null;
  return threadListTabProjectKeys(projects, "no-project").has(
    `${owner.environmentId}:${owner.projectId}`,
  )
    ? "no-project"
    : "projects";
}

import { useAtomValue } from "@effect/atom-react";
import type { ThreadListTab } from "@t3tools/client-runtime/state/thread-list";
import type { ScopedProjectRef, ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useComposerDraftStore } from "../composerDraftStore";
import { useProject, useQuietThreadShell } from "../state/entities";
import { serverEnvironment } from "../state/server";
import type { ThreadRouteTarget } from "../threadRoutes";

const NO_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null).pipe(
  Atom.withLabel("project-thread-list-tab:no-config"),
);

/**
 * The thread list tab that lists a project: No project for a scratch project. Null until the
 * project and its own environment's config have loaded, since a scratch project reads as a
 * regular one before its config arrives. Other environments, even unreachable ones, never hold
 * it back.
 */
export function useProjectThreadListTab(ref: ScopedProjectRef | null): ThreadListTab | null {
  const project = useProject(ref);
  const config = useAtomValue(
    ref === null ? NO_SERVER_CONFIG_ATOM : serverEnvironment.configValueAtom(ref.environmentId),
  );
  if (project === null || config === null) return null;
  return project.isScratch === true ? "no-project" : "projects";
}

/** The thread list tab that lists the page's thread or draft. */
export function useThreadRouteTargetTab(target: ThreadRouteTarget | null): ThreadListTab | null {
  const shell = useQuietThreadShell(target?.kind === "server" ? target.threadRef : null);
  const draft = useComposerDraftStore((store) =>
    target === null
      ? null
      : target.kind === "draft"
        ? store.getDraftSession(target.draftId)
        : store.getDraftThreadByRef(target.threadRef),
  );
  const owner = shell ?? draft;
  return useProjectThreadListTab(
    owner === null ? null : { environmentId: owner.environmentId, projectId: owner.projectId },
  );
}

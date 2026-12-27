import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { AuthFilesystemReadScope, type EnvironmentId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { useComposerDraftStore } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerCommands, registerMenuAction } from "~/shortcuts/dispatcher";
import { readProject, readThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { vcsEnvironment } from "~/state/vcs";
import { resolveThreadRouteTarget } from "~/threadRoutes";
import { OPEN_GIT_WINDOW_ATTRIBUTE } from "./GitHistoryButton";
import {
  activeGitComposerTargetAtom,
  activeGitTargetsAtom,
  openGitHistoryWindow,
  type HistoryTarget,
} from "./windows";

function readScratchWorkspaceRoot(environmentId: EnvironmentId): string | null | undefined {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  return config == null ? undefined : (config.scratchWorkspaceRoot ?? null);
}

function isKnownGitRepo(environmentId: EnvironmentId, cwd: string): boolean {
  const statusResult = appAtomRegistry.get(
    vcsEnvironment.status({ environmentId, input: { cwd, includeRemote: false } }),
  );
  const status = AsyncResult.getOrElse(statusResult, () => null);
  return Boolean(status?.isRepo);
}

function resolveFallbackRouteGitTarget(router: AnyRouter): HistoryTarget | null {
  const routeTarget = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (!routeTarget) return null;

  if (routeTarget.kind === "server") {
    const { threadRef } = routeTarget;
    if (!readEnvironmentScope(threadRef.environmentId, AuthFilesystemReadScope)) return null;
    const shell = readThreadShell(threadRef);
    if (!shell) return null;
    const project = readProject(scopeProjectRef(threadRef.environmentId, shell.projectId));
    if (!project) return null;
    const scratchRoot = readScratchWorkspaceRoot(threadRef.environmentId);
    if (scratchRoot === undefined || isScratchProject(project, scratchRoot)) return null;
    const cwd = shell.worktreePath ?? project.workspaceRoot;
    if (!isKnownGitRepo(threadRef.environmentId, cwd)) return null;
    appAtomRegistry.set(activeGitComposerTargetAtom, threadRef);
    return { environmentId: threadRef.environmentId, cwd, name: project.title };
  }

  const draft = useComposerDraftStore.getState().getDraftSession(routeTarget.draftId);
  if (!draft) return null;
  if (!readEnvironmentScope(draft.environmentId, AuthFilesystemReadScope)) return null;
  const project = readProject(scopeProjectRef(draft.environmentId, draft.projectId));
  if (!project) return null;
  const scratchRoot = readScratchWorkspaceRoot(draft.environmentId);
  if (scratchRoot === undefined || isScratchProject(project, scratchRoot)) return null;
  if (!isKnownGitRepo(draft.environmentId, project.workspaceRoot)) return null;
  return {
    environmentId: draft.environmentId,
    cwd: project.workspaceRoot,
    name: project.title,
  };
}

function triggerActiveGitWindow(router?: AnyRouter): boolean {
  if (!isElectron) return false;
  const button = [
    ...document.querySelectorAll<HTMLButtonElement>(`[${OPEN_GIT_WINDOW_ATTRIBUTE}]`),
  ].at(-1);
  if (button && !button.disabled) {
    button.click();
    return true;
  }
  const published = appAtomRegistry.get(activeGitTargetsAtom);
  if (published !== null) {
    return published[0] ? openGitHistoryWindow(published[0]) : false;
  }
  const fallback = router ? resolveFallbackRouteGitTarget(router) : null;
  return fallback ? openGitHistoryWindow(fallback) : false;
}

export function registerGitWindowCommand(router: AnyRouter): () => void {
  if (!isElectron) return () => {};
  const disposeKey = registerCommands(
    {
      "git.toggleWindow": (event) => {
        if (event.repeat) return false;
        const opened = triggerActiveGitWindow(router);
        if (!opened) return false;
        event.preventDefault();
        event.stopPropagation();
      },
    },
    { capture: true },
  );
  const disposeMenu = registerMenuAction("git.toggleWindow", () => {
    triggerActiveGitWindow(router);
  });
  return () => {
    disposeKey();
    disposeMenu();
  };
}

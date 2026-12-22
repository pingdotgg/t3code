import {
  threadChangedRepositories,
  threadGitRepositories,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { GitBranchIcon } from "lucide-react";
import { useEffect } from "react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadProjection, useQuietThreadShell } from "~/state/entities";
import { filesystemEnvironment, useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { useThreadRepositoryPins } from "~/threadRepositoryPinsStore";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import {
  activeGitComposerTargetAtom,
  activeGitTargetsAtom,
  openGitHistoryWindow,
  type HistoryTarget,
} from "./windows";

export const OPEN_GIT_WINDOW_ATTRIBUTE = "data-open-git-window";

function useHistoryRepositories(
  threadRef: ScopedThreadRef,
  project: EnvironmentProject,
  isServerThread: boolean,
) {
  const shell = useQuietThreadShell(isServerThread ? threadRef : null);
  const structure = useQuietThreadProjection(isServerThread ? threadRef : null);
  const pinned = useThreadRepositoryPins(threadRef);
  const { canReadFiles } = useFilesystemReadAccess(threadRef.environmentId);
  const cwd = shell?.worktreePath ?? project.workspaceRoot;
  const { taskFolder, folders } = useRepositoryFolders(
    threadRef,
    project,
    shell?.worktreePath ?? null,
    canReadFiles,
  );
  const status = useEnvironmentQuery(
    canReadFiles
      ? vcsEnvironment.status({
          environmentId: threadRef.environmentId,
          input: { cwd, includeRemote: false },
        })
      : null,
  );
  const repositories = threadGitRepositories({
    changed: structure ? threadChangedRepositories(structure.projection) : [],
    taskFolder: taskFolder.data?.taskFolder ?? null,
    folders: folders.data?.folders ?? null,
    threadCwd: cwd,
  });
  const candidates = [
    ...(status.data?.isRepo && taskFolder.data?.taskFolder?.projectIsWorktree !== false
      ? [{ cwd, name: project.title }]
      : []),
    ...repositories,
    ...pinned
      .filter(() => taskFolder.data?.taskFolder == null)
      .map((item) => ({ cwd: item.repositoryPath, name: item.name })),
  ];
  const targets = canReadFiles ? repositoryWindowTargets(threadRef.environmentId, candidates) : [];
  return {
    targets,
    pending: taskFolder.isPending || folders.isPending,
    error: taskFolder.error ?? folders.error,
  };
}

interface GitHistoryButtonProps {
  threadRef: ScopedThreadRef;
  project: EnvironmentProject;
  isServerThread: boolean;
}

export function GitHistoryButton({ threadRef, project, isServerThread }: GitHistoryButtonProps) {
  const gt = useGT();
  const { targets, pending, error } = useHistoryRepositories(threadRef, project, isServerThread);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the active thread's resolved Git targets for Alt+9, Command Palette, and Ask AI
  useEffect(() => {
    appAtomRegistry.set(activeGitTargetsAtom, targets);
    appAtomRegistry.set(activeGitComposerTargetAtom, threadRef);
    return () => {
      if (appAtomRegistry.get(activeGitTargetsAtom) === targets) {
        appAtomRegistry.set(activeGitTargetsAtom, null);
      }
      if (appAtomRegistry.get(activeGitComposerTargetAtom) === threadRef) {
        appAtomRegistry.set(activeGitComposerTargetAtom, null);
      }
    };
  }, [targets, threadRef]);

  const open = (target: HistoryTarget) => {
    if (!openGitHistoryWindow(target)) {
      toastManager.add({ type: "error", title: gt("Could not open the Git window.") });
    }
  };

  if (targets.length === 0) return null;
  if (targets.length === 1) {
    return (
      <ThreadDetailsControl
        part="meta"
        className="ms-auto"
        data-open-git-window=""
        disabled={pending || error !== null}
        aria-label={error ?? gt("Open Git window")}
        onClick={() => {
          if (targets[0]) open(targets[0]);
        }}
      >
        <GitBranchIcon size={15} aria-hidden />
        {gt("Git")}
      </ThreadDetailsControl>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        render={<ThreadDetailsControl part="meta" className="ms-auto" data-open-git-window="" />}
        disabled={pending || error !== null}
        aria-label={error ?? gt("Open Git window")}
      >
        <GitBranchIcon size={15} aria-hidden />
        {gt("Git")}
      </MenuTrigger>
      <MenuPopup align="end">
        {targets.map((target) => (
          <MenuItem key={target.cwd} onClick={() => open(target)}>
            <MenuItemLabel>{target.name}</MenuItemLabel>
            <span dir="ltr" className="max-w-60 truncate text-xs text-muted-foreground">
              {target.cwd}
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function useRepositoryFolders(
  threadRef: ScopedThreadRef,
  project: EnvironmentProject,
  worktreePath: string | null,
  canReadFiles: boolean,
) {
  const taskFolder = useEnvironmentQuery(
    canReadFiles && worktreePath
      ? filesystemEnvironment.taskFolder({
          environmentId: threadRef.environmentId,
          input: { worktreePath },
        })
      : null,
  );
  const folders = useEnvironmentQuery(
    canReadFiles && !worktreePath && (project.trackedFolders?.length ?? 0) > 0
      ? filesystemEnvironment.listFolders({
          environmentId: threadRef.environmentId,
          input: { projectId: project.id },
        })
      : null,
  );
  return { taskFolder, folders };
}

function repositoryWindowTargets(
  environmentId: HistoryTarget["environmentId"],
  candidates: readonly Pick<HistoryTarget, "cwd" | "name">[],
): HistoryTarget[] {
  return [
    ...new Map(
      candidates.map((item) => [item.cwd, { cwd: item.cwd, name: item.name, environmentId }]),
    ).values(),
  ];
}

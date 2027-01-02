import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { scratchRecoverySupport } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { missingWorkspacePath } from "@t3tools/contracts/orchestrationV2";

import { useProject } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";

export function useCanMoveThreadWorkspace(environmentId: EnvironmentId | null) {
  const permitted = useAtomValue(
    projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      environmentId !== null &&
      configs.get(environmentId)?.environment.capabilities.threadWorkspaceMoves === true,
  );
}

/** Reads both of the missing-folder card's server limits in one subscription. */
export function useScratchRecoverySupport(environmentId: EnvironmentId) {
  const permitted = useAtomValue(
    projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId),
  );
  return useAtomValue(environmentServerConfigsAtom, (configs) =>
    permitted ? scratchRecoverySupport(configs.get(environmentId)) : "none",
  );
}

export function useMissingWorkspace(thread: EnvironmentThreadShell | null | undefined) {
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;
  const recovery = useEnvironmentQuery(
    thread && cwd && missingWorkspacePath(thread.runtime?.lastError) === cwd
      ? filesystemEnvironment.workspaceRecovery({
          environmentId: thread.environmentId,
          input: {
            path: cwd,
            threadId: thread.id,
            failureKey: thread.runtime?.lastErrorSource ?? thread.latestRun?.runId ?? thread.id,
          },
        })
      : null,
  );
  if (
    !thread ||
    !cwd ||
    missingWorkspacePath(thread.runtime?.lastError) !== cwd ||
    // A failed check, such as on a connection without filesystem read, must not block sending.
    recovery.error !== null ||
    recovery.data?.entries[0]?.kind === "directory"
  )
    return null;
  return {
    path: cwd,
    changeProject: thread.worktreePath === null && project?.isScratch !== true,
    checking: recovery.isPending,
    check: recovery.refresh,
    // A message can restore the folder, so it goes out while the card keeps the other ways on.
    blocksSend: recovery.data?.restorable !== true,
  };
}

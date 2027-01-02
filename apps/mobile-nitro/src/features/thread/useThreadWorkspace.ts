import { useAtomValue } from "@effect/atom-react";
import { scratchRecoverySupport } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { missingWorkspacePath } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { filesystemEnvironment } from "../../state/filesystem.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { projectAtomOrNone } from "../../state/threads.ts";

const NO_PROJECT = Atom.make(null).pipe(Atom.withLabel("nitro:workspace-recovery:no-project"));
const NO_RECOVERY = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:workspace-recovery:none"),
);

export function useCanMoveThreadWorkspace(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(
    projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId),
  );
  const capable = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.threadWorkspaceMoves === true,
  );
  return permitted && environmentId !== null && capable;
}

/** Reads both of the missing-folder card's server limits in one subscription. */
export function useScratchRecoverySupport(environmentId: EnvironmentId) {
  const permitted = useAtomValue(
    projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId),
  );
  const support = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    scratchRecoverySupport,
  );
  return permitted ? support : "none";
}

export interface MissingWorkspaceState {
  readonly path: string;
  readonly changeProject: boolean;
  readonly checking: boolean;
  readonly check: () => void;
  /** False when a message can restore the folder: it goes out while the card keeps the other ways on. */
  readonly blocksSend: boolean;
}

export function useMissingWorkspace(
  thread: EnvironmentThreadShell | null | undefined,
): MissingWorkspaceState | null {
  const project = useAtomValue(
    thread ? projectAtomOrNone(thread.environmentId, thread.projectId) : NO_PROJECT,
  );
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;
  const matchesMissing =
    thread != null &&
    cwd != null &&
    cwd !== "" &&
    missingWorkspacePath(thread.runtime?.lastError) === cwd;
  const recoveryAtom = matchesMissing
    ? filesystemEnvironment.workspaceRecovery({
        environmentId: thread.environmentId,
        input: {
          path: cwd,
          threadId: thread.id,
          failureKey: thread.runtime?.lastErrorSource ?? thread.latestRun?.runId ?? thread.id,
        },
      })
    : null;
  const recovery = useAtomValue(recoveryAtom ?? NO_RECOVERY);
  if (!matchesMissing || recoveryAtom === null) return null;
  // A failed check, such as on a connection without filesystem read, must not block sending.
  if (recovery._tag === "Failure") return null;
  const data = AsyncResult.getOrElse(recovery, () => null);
  if (data?.entries[0]?.kind === "directory") return null;
  return {
    path: cwd,
    changeProject: thread.worktreePath === null && project?.isScratch !== true,
    checking: recovery.waiting,
    check: () => appAtomRegistry.refresh(recoveryAtom),
    blocksSend: data?.restorable !== true,
  };
}

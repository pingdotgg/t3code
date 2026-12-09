import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadPromoteToWorktreeInput,
  ThreadPromoteToWorktreeResult,
  ThreadWorkspaceDestination,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { registerThreadOverlay } from "../components/chat/threadOverlayRetention";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { projectEnvironment } from "./projects";
import { serverEnvironment } from "./server";

export const canMoveThreadWorkspaceAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .threadWorkspaceMoves === true &&
      get(projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId)),
  ),
);

export const canPromoteThreadToWorktreeAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make(
    (get) =>
      environmentId !== null &&
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .threadWorktreePromotion === true &&
      get(projectEnvironment.promoteThreadToWorktree.permissionAtom(environmentId)),
  ),
);

const promotingThreadKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);

export const isPromotingThreadToWorktreeAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => get(promotingThreadKeysAtom).has(threadKey)),
);

export async function promoteThreadToWorktree(
  threadRef: ScopedThreadRef,
  options?: {
    readonly promote?: (input: {
      readonly environmentId: EnvironmentId;
      readonly input: ThreadPromoteToWorktreeInput;
    }) => Promise<AtomCommandResult<ThreadPromoteToWorktreeResult, unknown>>;
  },
): Promise<ThreadPromoteToWorktreeResult | null> {
  const key = scopedThreadKey(threadRef);
  const current = appAtomRegistry.get(promotingThreadKeysAtom);
  if (current.has(key)) return null;
  if (
    options?.promote === undefined &&
    !appAtomRegistry.get(canPromoteThreadToWorktreeAtom(threadRef.environmentId))
  ) {
    return null;
  }
  appAtomRegistry.set(promotingThreadKeysAtom, new Set(current).add(key));
  let result: AtomCommandResult<ThreadPromoteToWorktreeResult, unknown>;
  try {
    result = await (options?.promote
      ? options.promote({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : runAtomCommand(
          appAtomRegistry,
          projectEnvironment.promoteThreadToWorktree,
          {
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId },
          },
          { reportFailure: false },
        ));
  } finally {
    const next = new Set(appAtomRegistry.get(promotingThreadKeysAtom));
    next.delete(key);
    appAtomRegistry.set(promotingThreadKeysAtom, next);
  }
  if (result._tag === "Success") {
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg("Moved to new worktree")),
        description: result.value.branch,
      }),
    );
    if (result.value.setupScript.status === "failed") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Worktree setup script failed")),
          description: result.value.setupScript.detail,
        }),
      );
    }
    if (result.value.leftOutDetail !== undefined) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Some repositories were left out")),
          description: result.value.leftOutDetail,
        }),
      );
    }
    return result.value;
  }
  if (!isAtomCommandInterrupted(result)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Failed to move to new worktree")),
        description:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      }),
    );
  }
  return null;
}

export interface ThreadWorkspaceDialogRequest {
  readonly id: number;
  readonly thread: ScopedThreadRef;
  readonly mode: "project" | "scratch";
  /** Preselected destination, set when the thread was dropped on a project folder. */
  readonly projectId?: ProjectId;
}

export const threadWorkspaceDialogAtom = Atom.make<ThreadWorkspaceDialogRequest | null>(null).pipe(
  Atom.keepAlive,
);

registerThreadOverlay((shown) => {
  const current = appAtomRegistry.get(threadWorkspaceDialogAtom);
  if (current !== null && !shown(scopedThreadKey(current.thread))) {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  }
  const palette = useCommandPaletteStore.getState();
  if (
    palette.open &&
    palette.openIntent?.kind === "change-workspace-folder" &&
    !shown(scopedThreadKey(palette.openIntent.target.thread))
  ) {
    dispatchCommandPalette({ _tag: "SetOpen", open: false });
  }
});

let nextRequestId = 0;

export function openThreadWorkspaceDialog(
  thread: ScopedThreadRef,
  mode: ThreadWorkspaceDestination["type"],
  projectId?: ProjectId,
) {
  if (mode === "directory" || mode === "project-directory") {
    if (isCommandPaletteMounted()) {
      dispatchCommandPalette({ _tag: "OpenWorkspaceFolder", target: { thread, mode } });
    }
    return;
  }
  appAtomRegistry.set(threadWorkspaceDialogAtom, {
    id: ++nextRequestId,
    thread,
    mode,
    ...(projectId !== undefined ? { projectId } : {}),
  });
}

/** Closes the dialog only while it still shows `request`, so a late move result spares a newer one. */
export function closeThreadWorkspaceDialog(request: ThreadWorkspaceDialogRequest) {
  if (appAtomRegistry.get(threadWorkspaceDialogAtom) === request) {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  }
}

export function readCanMoveThreadWorkspace(environmentId: EnvironmentId) {
  return appAtomRegistry.get(canMoveThreadWorkspaceAtom(environmentId));
}

/** The limits "Move to project" in the thread menu and a drop on a project folder share. */
export function canMoveThreadWorkspace(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "lineage" | "handoff">,
) {
  return (
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff) &&
    readCanMoveThreadWorkspace(thread.environmentId)
  );
}

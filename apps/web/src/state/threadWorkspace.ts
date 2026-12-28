import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadCanChangeProject } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWorkspaceDestination } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { registerThreadOverlay } from "../components/chat/threadOverlayRetention";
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

export interface ThreadWorkspaceDialogRequest {
  readonly id: number;
  readonly thread: ScopedThreadRef;
  readonly additionalThreads?: readonly ScopedThreadRef[];
  readonly mode: "project" | "scratch";
  /** Listed first, set when the thread was dropped on a project folder. */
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

export function openThreadProjectPicker(threads: readonly ScopedThreadRef[]) {
  const [thread, ...additionalThreads] = threads;
  if (!thread) return;
  appAtomRegistry.set(threadWorkspaceDialogAtom, {
    id: ++nextRequestId,
    thread,
    additionalThreads,
    mode: "project",
  });
}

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

/** The limits "Move to project" in the thread menu and a drop on a project folder share. */
export function canMoveThreadWorkspace(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "lineage" | "handoff">,
) {
  return (
    threadCanChangeProject(thread) &&
    appAtomRegistry.get(canMoveThreadWorkspaceAtom(thread.environmentId))
  );
}

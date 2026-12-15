import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  handoffAction,
  type HandoffProjectSelection,
} from "@t3tools/client-runtime/handoff-request";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { createThreadHandoffEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

export function useHandoffAction(selection: HandoffProjectSelection, canChooseFolder: boolean) {
  const m = useMessages();
  const { threadRef, previewTargetId } = selection;
  const previewAtom = threadHandoffEnvironment.previewProvisionAtom(threadRef, previewTargetId);
  const preview = useAtomValue(previewAtom);
  const retryPreview = useAtomRefresh(previewAtom);
  const action = handoffAction(selection, canChooseFolder, preview, m);
  const permitted = useAtomValue(
    threadHandoffEnvironment.start.permissionAtom(
      threadRef.environmentId,
      action.kind === "move" ? action.input : undefined,
    ),
  );
  return { action, permitted, retryPreview };
}

/** Whether `environmentId` offers links and this client may move its threads over one. */
export const canMoveThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      offersLinkedEnvironments(
        get(environmentPresentations.serverConfigsAtom).get(environmentId),
      ) && get(threadHandoffEnvironment.start.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`thread-handoff:available:${environmentId}`)),
);

export function readCanMoveThreads(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canMoveThreadsAtom(environmentId));
}

export const threadHandoffDialog = createThreadDialog("thread-handoff:dialog-thread");
export const openThreadHandoffDialog = threadHandoffDialog.open;

/** Failed moves this client closed, hidden until the environment clears them. */
export const dismissedThreadHandoffsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-handoff:dismissed"),
);

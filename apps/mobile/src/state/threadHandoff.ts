import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  handoffAction,
  type HandoffProjectSelection,
} from "@t3tools/client-runtime/handoff-request";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { createThreadHandoffEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";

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

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(threadHandoffEnvironment.start.permissionAtom(environmentId));
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}

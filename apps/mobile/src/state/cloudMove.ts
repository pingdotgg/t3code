import { useAtomValue } from "@effect/atom-react";
import {
  type CloudMove,
  type CloudMoveUi,
  createCloudMoves,
  MOVE_TO_CLOUD_LABEL,
  type SubagentClouds,
} from "@t3tools/client-runtime/state/cloudMove";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { type M, msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { peerLinkEnvironment } from "./peerLinks";
import { mintPairingCodeOn } from "./peerPairingCode";
import { environmentPresentations } from "./presentation";
import { threadHandoffEnvironment } from "./threadHandoff";
import { threadHasQueuedMessages } from "./use-thread-outbox";

const cloudMoves = createCloudMoves({
  registry: appAtomRegistry,
  presentationsAtom: environmentPresentations.presentationsAtom,
  peerLinks: peerLinkEnvironment,
  handoff: threadHandoffEnvironment,
  mint: mintPairingCodeOn,
});

const NO_CLOUD_ATOM = Atom.make<CloudMove | null>(null);

export const useSubagentClouds = (): SubagentClouds => useAtomValue(cloudMoves.subagentCloudsAtom);

const confirmLink: CloudMoveUi["confirm"] = (request) =>
  new Promise((resolve) => {
    void Dialog.confirm({
      ...request,
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });

const failed: CloudMoveUi["failed"] = (title, detail) => Dialog.alert(title, detail);

/** Whether subagents of these computers can go to the cloud now, linked first if the user agrees. */
export const linkCloudForSubagents = (
  environmentIds: ReadonlyArray<EnvironmentId>,
  m: M,
): Promise<boolean> =>
  cloudMoves.linkForSubagents(environmentIds, { resolve: m, confirm: confirmLink, failed });

/** Whether the user has a cloud that threads of `environmentId` can move to. */
export function useCanMoveToCloud(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? NO_CLOUD_ATOM : cloudMoves.cloudMoveAtom(environmentId),
    (move) => move !== null,
  );
}

/** One press: the thread continues in the user's cloud, linked first if they agree. */
export async function moveThreadToCloud(
  thread: ScopedThreadRef,
  m: M,
  show: {
    /** The thread, whose notice shows how the move goes and what stays behind. */
    readonly thread: () => void;
    readonly machinePicker: () => void;
  },
): Promise<void> {
  const move = appAtomRegistry.get(cloudMoves.cloudMoveAtom(thread.environmentId));
  if (move === null) return;
  if (move.kind === "choose") {
    show.machinePicker();
    return;
  }
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  if (threadHasQueuedMessages(scopedThreadKey(thread.environmentId, thread.threadId))) {
    Dialog.alert(
      m(MOVE_TO_CLOUD_LABEL),
      m(msg("A message is still waiting to send from this device. Send or discard it first.")),
    );
    return;
  }
  await cloudMoves.moveToCloud(thread, move, {
    resolve: m,
    confirm: confirmLink,
    started: show.thread,
    failed,
  });
}

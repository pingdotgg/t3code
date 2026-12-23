import {
  type CloudMoveUi,
  createCloudMoves,
  MOVE_TO_CLOUD_LABEL,
} from "@t3tools/client-runtime/state/cloudMove";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import { alert, confirmAlert } from "../ui/uikit.ts";
import { environmentPresentations } from "./environments.ts";
import { mintPairingCodeOn, peerLinkEnvironment, threadHandoffEnvironment } from "./peerLinks.ts";
import { appAtomRegistry } from "./registry.ts";
import { threadOutboxAtom } from "./threadOutbox.ts";

export const cloudMoves = createCloudMoves({
  registry: appAtomRegistry,
  presentationsAtom: environmentPresentations.presentationsAtom,
  peerLinks: peerLinkEnvironment,
  handoff: threadHandoffEnvironment,
  mint: mintPairingCodeOn,
});

const confirmLink: CloudMoveUi["confirm"] = ({ title, message, confirmText }) =>
  confirmAlert({ title, message, confirmTitle: confirmText });

/** Whether subagents of these computers can go to the cloud now, linked first if the user agrees. */
export const linkCloudForSubagents = (
  environmentIds: ReadonlyArray<EnvironmentId>,
): Promise<boolean> =>
  cloudMoves.linkForSubagents(environmentIds, {
    resolve: m,
    confirm: confirmLink,
    failed: alert,
  });

/** One press: the thread continues in the user's cloud, linked first if they agree. */
export async function moveThreadToCloud(
  thread: ScopedThreadRef,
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
  if (
    appAtomRegistry
      .get(threadOutboxAtom)
      .some(
        (entry) =>
          entry.environmentId === thread.environmentId && entry.threadId === thread.threadId,
      )
  ) {
    alert(
      m(MOVE_TO_CLOUD_LABEL),
      m(msg("A message is still waiting to send from this device. Send or discard it first.")),
    );
    return;
  }
  await cloudMoves.moveToCloud(thread, move, {
    resolve: m,
    confirm: confirmLink,
    started: show.thread,
    failed: alert,
  });
}

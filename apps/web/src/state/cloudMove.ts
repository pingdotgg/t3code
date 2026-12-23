import { createCloudMoves, HANDOFF_STAYS_BEHIND } from "@t3tools/client-runtime/state/cloudMove";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  type EnvironmentThreadShell,
  threadRuntimeCanArchive,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { type M, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { mintPairingCodeOn } from "./peerPairingCode";
import { peerLinkEnvironment } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { openThreadHandoffDialog, threadHandoffEnvironment } from "./threadHandoff";

export const cloudMoves = createCloudMoves({
  registry: appAtomRegistry,
  presentationsAtom: environmentPresentations.presentationsAtom,
  peerLinks: peerLinkEnvironment,
  handoff: threadHandoffEnvironment,
  mint: mintPairingCodeOn,
});

const confirmLink = async ({ title, message }: { title: string; message: string }) =>
  (await readLocalApi()?.dialogs.confirm([title, message].join("\n"))) === true;

const failed = (title: string, description: string) => {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
};

/** Whether subagents of these computers can go to the cloud now, linked first if the user agrees. */
export const linkCloudForSubagents = (
  environmentIds: ReadonlyArray<EnvironmentId>,
  m: M,
): Promise<boolean> =>
  cloudMoves.linkForSubagents(environmentIds, { resolve: m, confirm: confirmLink, failed });

type MovableThread = Pick<EnvironmentThreadShell, "environmentId" | "handoff" | "runtime">;

const readCloudMove = (thread: MovableThread) =>
  threadCanStartHandoff(thread.handoff)
    ? appAtomRegistry.get(cloudMoves.cloudMoveAtom(thread.environmentId))
    : null;

export const canMoveToCloud = (thread: MovableThread): boolean => readCloudMove(thread) !== null;

/** One press: the thread continues in the user's cloud, linked first if they agree. */
export async function moveThreadToCloud(
  threadRef: ScopedThreadRef,
  thread: MovableThread,
  m: M,
): Promise<void> {
  const move = readCloudMove(thread);
  if (move === null) return;
  if (move.kind === "choose") {
    openThreadHandoffDialog(threadRef);
    return;
  }
  const waits = !threadRuntimeCanArchive(thread.runtime);
  await cloudMoves.moveToCloud(threadRef, move, {
    resolve: m,
    confirm: confirmLink,
    started: (machine) => {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: waits
            ? m(msg`Moving to ${{ machine }} when this turn ends`)
            : m(msg`Moving to ${{ machine }}…`),
          description: m(HANDOFF_STAYS_BEHIND),
        }),
      );
    },
    failed,
  });
}

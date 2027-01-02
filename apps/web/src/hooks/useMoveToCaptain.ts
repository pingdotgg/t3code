import { captainsFor, type ListedCaptain } from "@t3tools/client-runtime/state/captain";
import {
  captainClaimEnvironments,
  type CaptainMove,
  sendCaptainMoves,
} from "@t3tools/client-runtime/state/captain-moves";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react";

import { offerCaptainLink } from "../captainLinkStore";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentCaptainsEnabled, readThreadShell } from "../state/entities";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { showThreadUndoNotice } from "./showThreadUndoNotice";

/** The captains that take threads now, the newest first. */
export const readCaptains = (): ReadonlyArray<ListedCaptain> => {
  // Nothing keeps the list mounted, so each read goes through every loaded thread.
  const environmentIds = [...appAtomRegistry.get(environmentServerConfigsAtom).keys()];
  if (!environmentIds.some(readEnvironmentCaptainsEnabled)) return [];
  return appAtomRegistry
    .get(environmentThreadShells.listedCaptainsAtom)
    .filter(({ environmentId }) => readEnvironmentCaptainsEnabled(environmentId));
};

/** The machines that hand threads to captains on other machines. */
export const readCaptainClaims = () =>
  captainClaimEnvironments(appAtomRegistry.get(environmentServerConfigsAtom));

/** The captains these threads can move to now, the newest first. */
export const readCaptainsFor = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  captainsFor(threads, readCaptains(), readCaptainClaims());

/** Moves threads to a captain, or takes them back from the one that runs them. Both can be undone. */
export function useMoveToCaptain() {
  const m = useMessages();
  const assign = useAtomCommand(threadEnvironment.assignCaptain, { reportFailure: false });
  const moveLinked = useAtomCommand(threadEnvironment.moveLinkedToCaptain, {
    reportFailure: false,
  });
  return async (threads: ReadonlyArray<ScopedThreadRef>, move: CaptainMove) => {
    const moves = "to" in move;
    const send = (batch: ReadonlyArray<ScopedThreadRef>, direction: CaptainMove) =>
      sendCaptainMoves(batch, direction, {
        assign: (thread, input) =>
          assign({
            environmentId: thread.environmentId,
            input: { threadId: thread.threadId, move: input },
          }),
        moveLinked: (captain, thread, input) =>
          moveLinked({
            environmentId: captain.environmentId,
            input: {
              captainThreadId: captain.threadId,
              environmentId: thread.environmentId,
              threadId: thread.threadId,
              move: input,
            },
          }),
        offerLink: offerCaptainLink,
      });
    const moving = threads
      .filter((thread) => !(moves && readThreadShell(thread)?.captain))
      .map((thread) => ({ thread, claim: ThreadUndo.begin("captain", scopedThreadKey(thread)) }));
    const results = await send(
      moving.map(({ thread }) => thread),
      move,
    );
    moving.forEach(({ claim, thread }, index) => {
      const result = results[index]!;
      if (result._tag === "Success") {
        showThreadUndoNotice({
          action: moves ? "MovedToCaptain" : "RemovedFromCaptain",
          claim,
          undo: async () => {
            const [undone] = await send([thread], moves ? { from: move.to } : { to: move.from });
            return undone!._tag === "Declined"
              ? { _tag: "Refused", message: m(msg("The machines are not linked.")) }
              : undone!;
          },
          failureTitle: moves
            ? msg("Could not remove the thread from the captain")
            : msg("Could not move the thread to the captain"),
        });
        return;
      }
      claim.finish();
      if (result._tag === "Declined" || isAtomCommandInterrupted(result)) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: moves
            ? m(msg("Could not move the thread to the captain"))
            : m(msg("Could not remove the thread from the captain")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    });
  };
}

export const threadRefsOf = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id));

export const captainRefOf = (captain: Pick<ListedCaptain, "environmentId" | "id">) =>
  scopeThreadRef(captain.environmentId, captain.id);

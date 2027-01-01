import { captainsFor } from "@t3tools/client-runtime/state/captain";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentCaptainsEnabled, readThreadShell } from "../state/entities";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { showThreadUndoNotice } from "./showThreadUndoNotice";

type Move = { readonly to: ThreadId } | { readonly from: ThreadId };

/** The captains that take threads now, the newest first. */
export const readCaptains = () =>
  appAtomRegistry
    .get(environmentThreadShells.listedCaptainsAtom)
    .filter(({ environmentId }) => readEnvironmentCaptainsEnabled(environmentId));

/** The captains these threads can move to now, the newest first. */
export const readCaptainsFor = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  captainsFor(threads, readCaptains());

/** Moves threads to a captain, or takes them back from the one that runs them. Both can be undone. */
export function useMoveToCaptain() {
  const m = useMessages();
  const assign = useAtomCommand(threadEnvironment.assignCaptain, { reportFailure: false });
  return (threads: ReadonlyArray<ScopedThreadRef>, move: Move) => {
    const moves = "to" in move;
    for (const threadRef of threads) {
      if (moves && readThreadShell(threadRef)?.captain) continue;
      const send = (direction: Move) =>
        assign({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, move: direction },
        });
      const claim = ThreadUndo.begin("captain", scopedThreadKey(threadRef));
      void send(move).then((result) => {
        if (result._tag !== "Failure") {
          showThreadUndoNotice({
            action: moves ? "MovedToCaptain" : "RemovedFromCaptain",
            claim,
            undo: () => send(moves ? { from: move.to } : { to: move.from }),
            failureTitle: moves
              ? msg("Could not remove the thread from the captain")
              : msg("Could not move the thread to the captain"),
          });
          return;
        }
        claim.finish();
        if (isAtomCommandInterrupted(result)) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: moves
              ? m(msg("Could not move the thread to the captain"))
              : m(msg("Could not remove the thread from the captain")),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          }),
        );
      });
    }
  };
}

export const threadRefsOf = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id));

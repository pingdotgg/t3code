import { type CaptainGroupOffer, makeCaptain } from "@t3tools/client-runtime/state/captain";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { readCaptainClaims, threadRefsOf, useMoveToCaptain } from "./useMoveToCaptain";

async function askAboutGroup(offer: CaptainGroupOffer) {
  let alone = false;
  const request = requestConfirmDialog(`${offer.title}\n${offer.message}`, {
    initialFocus: "confirm",
    confirmLabel: offer.move,
    alternative: {
      label: offer.alone,
      onSelect: () => {
        alone = true;
      },
    },
  });
  // With nowhere to ask, the thread becomes a captain on its own.
  if (request === undefined) return "alone";
  return (await request) ? "move" : alone ? "alone" : null;
}

/**
 * Makes a thread a captain, or an ordinary thread again, and says why when the server refuses.
 * A thread in a group asks first whether the rest of the group moves to it.
 * Resolves to whether it did.
 */
export function useSetThreadCaptain() {
  const m = useMessages();
  const setCaptain = useAtomCommand(threadEnvironment.setCaptain, { reportFailure: false });
  const moveToCaptain = useMoveToCaptain();
  const send = async (threadRef: ScopedThreadRef, captain: boolean) => {
    const result = await setCaptain({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, captain },
    });
    if (result._tag !== "Failure") return true;
    if (isAtomCommandInterrupted(result)) return false;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: captain
          ? m(msg("Could not make this thread a captain"))
          : m(msg("Could not turn this captain back into a thread")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      }),
    );
    return false;
  };
  return (threadRef: ScopedThreadRef, captain: boolean) =>
    captain
      ? makeCaptain(
          {
            ref: threadRef,
            readThreads: () =>
              appAtomRegistry.get(environmentThreadShells.liveNavigationThreadShellsAtom),
            claims: readCaptainClaims(),
            ask: askAboutGroup,
            promote: () => send(threadRef, true),
            move: (threads) => void moveToCaptain(threadRefsOf(threads), { to: threadRef }),
          },
          m,
        )
      : send(threadRef, false);
}

import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type CaptainGroupOffer,
  makeCaptain,
  moveThreadsWithOneUndo,
} from "@t3tools/client-runtime/state/captain";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { alert, showAlert } from "../../ui/uikit.ts";
import { showThreadUndoNotice } from "../home/threadUndoNotice.ts";

async function sendCaptain(
  { environmentId, threadId }: ScopedThreadRef,
  captain: boolean,
): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setCaptain,
    { environmentId, input: { threadId, captain } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    alert(
      captain
        ? m(msg("Could not make this thread a captain"))
        : m(msg("Could not turn this captain back into a thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Check the connection and try again.")),
    );
  }
  return false;
}

async function askAboutGroup(offer: CaptainGroupOffer) {
  const move = { answer: "move" as const, action: { title: offer.move } };
  const alone = { answer: "alone" as const, action: { title: offer.alone } };
  const cancel = { answer: null, action: { title: offer.cancel, style: "cancel" as const } };
  // iOS stacks the first choice on top. Android makes the last one the main button.
  const choices = Platform.OS === "ios" ? [move, alone, cancel] : [cancel, alone, move];
  const index = await showAlert(
    offer.title,
    offer.message,
    choices.map(({ action }) => action),
  );
  return choices[index]?.answer ?? null;
}

/**
 * Makes a thread a captain, or an ordinary thread again. A thread in a group asks first whether
 * the rest of the group moves to it. Resolves to whether it did.
 */
export function setThreadCaptain(threadRef: ScopedThreadRef, captain: boolean): Promise<boolean> {
  if (!captain) return sendCaptain(threadRef, false);
  return makeCaptain(
    {
      ref: threadRef,
      readThreads: () =>
        appAtomRegistry.get(environmentThreadShells.liveNavigationThreadShellsAtom),
      ask: askAboutGroup,
      promote: () => sendCaptain(threadRef, true),
      move: (threads) =>
        void moveThreads(
          threads.map(({ environmentId, id }) => ({ environmentId, threadId: id })),
          { to: threadRef.threadId },
        ),
    },
    m,
  );
}

type Move = { readonly to: ThreadId } | { readonly from: ThreadId };

const moveThreads = (threads: ReadonlyArray<ScopedThreadRef>, move: Move) =>
  moveThreadsWithOneUndo(
    threads,
    move,
    {
      send: ({ environmentId, threadId }, direction) =>
        runAtomCommand(
          appAtomRegistry,
          threadEnvironment.assignCaptain,
          { environmentId, input: { threadId, move: direction } },
          { reportFailure: false },
        ),
      alert,
      showUndo: showThreadUndoNotice,
    },
    m,
  );

/** Moves a thread to a captain, or takes it back from the one that runs it. Both can be undone. */
export function moveThreadToCaptain(threadRef: ScopedThreadRef, move: Move): Promise<void> {
  return moveThreads([threadRef], move);
}

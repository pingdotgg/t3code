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
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, type M } from "gt-react-native";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { showThreadUndoNotice } from "../home/thread-undo-notice";

type ThreadRef = Pick<EnvironmentThreadShell, "environmentId" | "id">;

async function sendCaptain(thread: ThreadRef, captain: boolean, m: M): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setCaptain,
    { environmentId: thread.environmentId, input: { threadId: thread.id, captain } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    Dialog.alert(
      captain
        ? m(msg("Could not make this thread a captain"))
        : m(msg("Could not turn this captain back into a thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Check the connection and try again.")),
    );
  }
  return false;
}

function askAboutGroup(offer: CaptainGroupOffer) {
  return new Promise<"move" | "alone" | null>((resolve) => {
    const move = { text: offer.move, isPreferred: true, onPress: () => resolve("move") };
    const alone = { text: offer.alone, onPress: () => resolve("alone") };
    const cancel = { text: offer.cancel, style: "cancel" as const, onPress: () => resolve(null) };
    Dialog.alert(
      offer.title,
      offer.message,
      // iOS stacks the first choice on top. Android fills the last one.
      Platform.OS === "ios" ? [move, alone, cancel] : [cancel, alone, move],
      { cancelable: true, onDismiss: () => resolve(null) },
    );
  });
}

/**
 * Makes a thread a captain, or an ordinary thread again. A thread in a group asks first whether
 * the rest of the group moves to it. Resolves to whether it did.
 */
export function setThreadCaptain(thread: ThreadRef, captain: boolean, m: M): Promise<boolean> {
  if (!captain) return sendCaptain(thread, false, m);
  return makeCaptain(
    {
      ref: { environmentId: thread.environmentId, threadId: thread.id },
      readThreads: () =>
        appAtomRegistry.get(environmentThreadShells.liveNavigationThreadShellsAtom),
      ask: askAboutGroup,
      promote: () => sendCaptain(thread, true, m),
      move: (threads) =>
        void moveThreads(
          threads.map(({ environmentId, id }) => ({ environmentId, threadId: id })),
          { to: thread.id },
          m,
        ),
    },
    m,
  );
}

type Move = { readonly to: ThreadId } | { readonly from: ThreadId };

const moveThreads = (threads: ReadonlyArray<ScopedThreadRef>, move: Move, m: M) =>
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
      alert: (title, message) => Dialog.alert(title, message),
      showUndo: showThreadUndoNotice,
    },
    m,
  );

/** Moves a thread to a captain, or takes it back from the one that runs it. Both can be undone. */
export function moveThreadToCaptain(thread: ThreadRef, move: Move, m: M): Promise<void> {
  return moveThreads([{ environmentId: thread.environmentId, threadId: thread.id }], move, m);
}

import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { alert } from "../../ui/uikit.ts";
import { showThreadUndoNotice } from "../home/threadUndoNotice.ts";

/** Makes a thread a captain, or an ordinary thread again. Resolves to whether it did. */
export async function setThreadCaptain(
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

type Move = { readonly to: ThreadId } | { readonly from: ThreadId };

/** Moves a thread to a captain, or takes it back from the one that runs it. Both can be undone. */
export async function moveThreadToCaptain(
  { environmentId, threadId }: ScopedThreadRef,
  move: Move,
): Promise<void> {
  const moves = "to" in move;
  const sequence = ThreadUndo.nextSequence();
  const claim = ThreadUndo.begin("captain", `${environmentId}:${threadId}`);
  const send = async (direction: Move) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.assignCaptain,
      { environmentId, input: { threadId, move: direction } },
      { reportFailure: false },
    );
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      alert(
        "from" in direction
          ? m(msg("Could not remove the thread from the captain"))
          : m(msg("Could not move the thread to the captain")),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Check the connection and try again.")),
      );
    }
    return false;
  };
  if (!(await send(move))) {
    claim.finish();
    return;
  }
  showThreadUndoNotice({
    action: moves ? "MovedToCaptain" : "RemovedFromCaptain",
    sequence,
    claim,
    undo: async () => void (await send(moves ? { from: move.to } : { to: move.from })),
  });
}

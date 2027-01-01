import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, type M } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadEnvironment } from "../../state/threads";
import { showThreadUndoNotice } from "../home/thread-undo-notice";

/** Makes a thread a captain, or an ordinary thread again. Resolves to whether it did. */
export async function setThreadCaptain(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  captain: boolean,
  m: M,
): Promise<boolean> {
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

type Move = { readonly to: ThreadId } | { readonly from: ThreadId };

/** Moves a thread to a captain, or takes it back from the one that runs it. Both can be undone. */
export async function moveThreadToCaptain(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  move: Move,
  m: M,
): Promise<void> {
  const moves = "to" in move;
  const sequence = ThreadUndo.nextSequence();
  const claim = ThreadUndo.begin("captain", `${thread.environmentId}:${thread.id}`);
  const send = async (direction: Move) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.assignCaptain,
      { environmentId: thread.environmentId, input: { threadId: thread.id, move: direction } },
      { reportFailure: false },
    );
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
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

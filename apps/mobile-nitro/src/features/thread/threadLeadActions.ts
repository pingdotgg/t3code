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

/** Makes a thread a lead, or an ordinary thread again. Resolves to whether it did. */
export async function setThreadLead(
  { environmentId, threadId }: ScopedThreadRef,
  lead: boolean,
): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setLead,
    { environmentId, input: { threadId, lead } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    alert(
      lead
        ? m(msg("Could not make this thread a lead"))
        : m(msg("Could not turn this lead back into a thread")),
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Check the connection and try again.")),
    );
  }
  return false;
}

type Move = { readonly to: ThreadId } | { readonly from: ThreadId };

/** Moves a thread to a lead, or takes it back from the one that runs it. Both can be undone. */
export async function moveThreadToLead(
  { environmentId, threadId }: ScopedThreadRef,
  move: Move,
): Promise<void> {
  const moves = "to" in move;
  const sequence = ThreadUndo.nextSequence();
  const claim = ThreadUndo.begin("lead", `${environmentId}:${threadId}`);
  const send = async (direction: Move) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.assignLead,
      { environmentId, input: { threadId, move: direction } },
      { reportFailure: false },
    );
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      alert(
        "from" in direction
          ? m(msg("Could not remove the thread from the lead"))
          : m(msg("Could not move the thread to the lead")),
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
    action: moves ? "MovedToLead" : "RemovedFromLead",
    sequence,
    claim,
    undo: async () => void (await send(moves ? { from: move.to } : { to: move.from })),
  });
}

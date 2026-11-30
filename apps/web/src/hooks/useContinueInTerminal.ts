import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";

import { cliSessionRefusal } from "../components/cliSession.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { continueCliSessionInTerminal } from "../rpc/cliSessions";
import { useAtomCommand } from "../state/use-atom-command";
import { writeTextToClipboard } from "./useCopyToClipboard";

/** Releases a Claude thread to a terminal and copies the command that resumes it. */
export function useContinueInTerminal() {
  const gt = useGT();
  const m = useMessages();
  const continueInTerminal = useAtomCommand(continueCliSessionInTerminal, {
    reportFailure: false,
  });

  return async (threadRef: ScopedThreadRef) => {
    const result = await continueInTerminal({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      const refusal = cliSessionRefusal(error);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Couldn't continue in a terminal"),
          description:
            refusal !== null
              ? m(refusal)
              : error instanceof Error
                ? error.message
                : gt("An error occurred."),
        }),
      );
      return;
    }
    const { command } = result.value;
    const copied = await writeTextToClipboard(command, {
      target: "command",
      unavailableMessage: msg("Clipboard API is unavailable while copying command."),
      failureMessage: msg("Failed to copy command to the clipboard."),
    }).then(
      () => true,
      () => false,
    );
    toastManager.add({
      type: copied ? "success" : "info",
      title: copied ? gt("Copied. Run it in a terminal") : gt("Run this in a terminal"),
      description: command,
    });
  };
}

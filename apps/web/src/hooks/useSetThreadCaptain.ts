import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

/**
 * Makes a thread a captain, or an ordinary thread again, and says why when the server refuses.
 * Resolves to whether it did.
 */
export function useSetThreadCaptain() {
  const m = useMessages();
  const setCaptain = useAtomCommand(threadEnvironment.setCaptain, { reportFailure: false });
  return async (threadRef: ScopedThreadRef, captain: boolean) => {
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
}

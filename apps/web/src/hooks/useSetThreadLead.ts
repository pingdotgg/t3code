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
 * Makes a thread a lead, or an ordinary thread again, and says why when the server refuses.
 * Resolves to whether it did.
 */
export function useSetThreadLead() {
  const m = useMessages();
  const setLead = useAtomCommand(threadEnvironment.setLead, { reportFailure: false });
  return async (threadRef: ScopedThreadRef, lead: boolean) => {
    const result = await setLead({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, lead },
    });
    if (result._tag !== "Failure") return true;
    if (isAtomCommandInterrupted(result)) return false;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: lead
          ? m(msg("Could not make this thread a lead"))
          : m(msg("Could not turn this lead back into a thread")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      }),
    );
    return false;
  };
}

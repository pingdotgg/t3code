import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/** Answers a thread's approvals outside its own chat, keeping the last failure to show beside them. */
export function useApprovalDecision(thread: ScopedThreadRef) {
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    setResponding(true);
    setError(null);
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId, decision },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
      );
    }
    setResponding(false);
    return result;
  };
  return { responding, error, decide };
}

import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { citationFromViewedThread } from "@t3tools/client-runtime/citation-source";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadDetails } from "../../state/threads";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/** Shows the response a quote came from, in the thread the quote shows in when that one has it. */
export function useGoToCitedMessage(threadRef: ScopedThreadRef | null) {
  const openLinkedThread = useOpenLinkedThread();
  return (citation: AssistantCitation, options?: { readonly highlight?: boolean }) => {
    const target = citationFromViewedThread(
      citation,
      threadRef,
      threadRef === null
        ? []
        : (appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection
            .visibleTurnItems ?? []),
    );
    const key = scopedThreadKey(target);
    requestThreadMessageJump(
      key,
      target.messageId,
      options?.highlight === false ? undefined : target,
    );
    if (threadRef === null || key !== scopedThreadKey(threadRef)) openLinkedThread(target);
  };
}

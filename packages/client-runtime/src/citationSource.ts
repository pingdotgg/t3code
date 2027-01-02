import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";

import type { ThreadStructureVisibleTurnItem } from "./state/models.ts";

/**
 * Where a quote clicked in `viewed` leads: that thread when its history holds the quoted reply, as
 * a fork's does, else the thread the quote was taken in. `rows` are the viewed thread's loaded ones.
 */
export function citationFromViewedThread(
  citation: AssistantCitation,
  viewed: ScopedThreadRef | null,
  rows: ReadonlyArray<ThreadStructureVisibleTurnItem>,
): AssistantCitation {
  if (
    viewed === null ||
    viewed.environmentId !== citation.environmentId ||
    viewed.threadId === citation.threadId
  ) {
    return citation;
  }
  const { messageId } = citation;
  const held = rows.some(({ item, visibility, sourceThreadId }) => {
    if (("messageId" in item && item.messageId === messageId) || String(item.id) === messageId) {
      return true;
    }
    // A fork inherits history from its start, so an inherited message that quotes its own thread
    // has the reply above it, even while that page is not loaded.
    if (
      visibility !== "inherited" ||
      sourceThreadId !== citation.threadId ||
      item.type !== "user_message"
    ) {
      return false;
    }
    return (
      collectAssistantCitations(item.text).some(
        (quote) => quote.citation.messageId === messageId,
      ) ||
      item.context?.records.some(
        (record) =>
          record.kind === "response" &&
          "citation" in record &&
          record.citation.messageId === messageId,
      ) === true
    );
  });
  return held ? { ...citation, threadId: viewed.threadId } : citation;
}

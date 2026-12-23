import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { MessageId } from "@t3tools/contracts/baseSchemas";

// A palette message result opens its thread at that message. The thread
// screen reads the request while it shows that thread, and finishes it once
// the feed is there or the message cannot be found. A request whose thread
// never showed lapses, so a later plain open does not jump, as on web.
const PENDING_JUMP_MS = 30_000;
// About as long as desktop's pulse, hold and fade on a cited passage.
const CITATION_HIGHLIGHT_MS = 3_000;
let pending: {
  readonly threadKey: string;
  readonly messageId: MessageId;
  readonly citation: AssistantCitation | undefined;
  readonly at: number;
} | null = null;
let highlighted: AssistantCitation | null = null;
let highlightTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

/** A quote's jump also highlights its passage once the message is on screen. */
export function requestThreadMessageJump(
  threadKey: string,
  messageId: MessageId,
  citation?: AssistantCitation,
): void {
  pending = { threadKey, messageId, citation, at: Date.now() };
  notify();
}

/** The message this thread should open at, if a palette pick asked for one. */
export function pendingThreadMessageJump(threadKey: string): MessageId | null {
  return pending?.threadKey === threadKey && Date.now() - pending.at < PENDING_JUMP_MS
    ? pending.messageId
    : null;
}

/**
 * Call once the feed has scrolled to the message, before finishing the jump. Returns whether a
 * quoted passage is now highlighted.
 */
export function highlightJumpedCitation(threadKey: string): boolean {
  if (pending?.threadKey !== threadKey || !pending.citation) return false;
  if (highlightTimer !== null) clearTimeout(highlightTimer);
  highlighted = pending.citation;
  highlightTimer = setTimeout(() => {
    highlighted = null;
    highlightTimer = null;
    notify();
  }, CITATION_HIGHLIGHT_MS);
  notify();
  return true;
}

/** The passage to highlight in this message, while a quote's jump to it is fresh. */
export function highlightedCitation(
  source: Pick<AssistantCitation, "threadId" | "messageId">,
): AssistantCitation | null {
  return highlighted?.threadId === source.threadId && highlighted.messageId === source.messageId
    ? highlighted
    : null;
}

export function finishThreadMessageJump(threadKey: string): void {
  if (pending?.threadKey !== threadKey) return;
  pending = null;
  notify();
}

export function subscribeThreadMessageJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

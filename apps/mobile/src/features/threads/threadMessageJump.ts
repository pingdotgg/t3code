import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadSearchMatchThread,
  type EnvironmentThreadSearchMatch,
} from "@t3tools/client-runtime/state/thread-search";
import type { MessageId, TurnItemId } from "@t3tools/contracts";

// A palette message result opens its thread at that message. The thread
// screen reads the request while it shows that thread, and finishes it once
// the feed is there or the message cannot be found. A request whose thread
// never showed lapses, so a later plain open does not jump, as on web.
const PENDING_JUMP_MS = 30_000;
type ThreadMessageJump = {
  readonly threadKey: string;
  readonly messageId: MessageId;
  /** The command to open at. The message before it stands in if the feed cannot show it. */
  readonly commandId: TurnItemId | null;
  readonly at: number;
};
let pending: ThreadMessageJump | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestThreadMessageJump(
  threadKey: string,
  messageId: MessageId,
  commandId: TurnItemId | null = null,
): void {
  pending = { threadKey, messageId, commandId, at: Date.now() };
  notify();
}

/** Opens the thread a search match is in at that match, once the thread shows. */
export function requestThreadSearchMatchJump(match: EnvironmentThreadSearchMatch): void {
  if (!match.messageId) return;
  requestThreadMessageJump(
    scopedThreadKey(threadSearchMatchThread(match)),
    match.messageId,
    match.turnItemId,
  );
}

/** Where this thread should open, if a palette pick asked for a place in it. */
export function pendingThreadMessageJump(threadKey: string): ThreadMessageJump | null {
  return pending?.threadKey === threadKey && Date.now() - pending.at < PENDING_JUMP_MS
    ? pending
    : null;
}

/** The jump's command cannot load, so the thread opens at the message before it. */
export function dropThreadJumpCommand(threadKey: string): void {
  if (pending?.threadKey !== threadKey) return;
  pending = { ...pending, commandId: null };
  notify();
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

import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadSearchMatchThread,
  type EnvironmentThreadSearchMatch,
} from "@t3tools/client-runtime/state/thread-search";
import type { MessageId, RunId, TurnItemId } from "@t3tools/contracts";

// A palette message result opens its thread at that message. The thread
// screen reads the request while it shows that thread, and finishes it once
// the feed is there or the message cannot be found. A request whose thread
// never showed lapses, so a later plain open does not jump, as on web.
const PENDING_JUMP_MS = 30_000;
type ThreadMessageJump = {
  readonly threadKey: string;
  /** The command itself when no message comes before it. */
  readonly messageId: MessageId | TurnItemId;
  /** The command to open at. The message before it stands in if the feed cannot show it. */
  readonly command: { readonly id: TurnItemId; readonly runId: RunId | null } | null;
  readonly at: number;
};
let pending: ThreadMessageJump | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestThreadMessageJump(
  threadKey: string,
  messageId: ThreadMessageJump["messageId"],
  command: ThreadMessageJump["command"] = null,
): void {
  pending = { threadKey, messageId, command, at: Date.now() };
  notify();
}

/** Opens the thread a search match is in at that match, once the thread shows. */
export function requestThreadSearchMatchJump(match: EnvironmentThreadSearchMatch): void {
  const messageId = match.messageId ?? match.turnItemId;
  if (!messageId) return;
  requestThreadMessageJump(
    scopedThreadKey(threadSearchMatchThread(match)),
    messageId,
    match.turnItemId ? { id: match.turnItemId, runId: match.runId ?? null } : null,
  );
}

/** Where this thread should open, if a palette pick asked for a place in it. */
export function pendingThreadMessageJump(threadKey: string): ThreadMessageJump | null {
  return pending?.threadKey === threadKey && Date.now() - pending.at < PENDING_JUMP_MS
    ? pending
    : null;
}

/** The jump's command cannot load, so the thread opens at the message before it, if any. */
export function dropThreadJumpCommand(threadKey: string): void {
  if (pending?.threadKey !== threadKey) return;
  pending = pending.messageId === pending.command?.id ? null : { ...pending, command: null };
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

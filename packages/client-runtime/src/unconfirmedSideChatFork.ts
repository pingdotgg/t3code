import { CommandId, MessageId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UnconfirmedSideChatTurn = Schema.Struct({
  commandId: CommandId,
  messageId: MessageId,
});
export type UnconfirmedSideChatTurn = typeof UnconfirmedSideChatTurn.Type;

const UnconfirmedSideChatFork = Schema.fromJsonString(
  Schema.Struct({
    targetThreadId: ThreadId,
    commandId: CommandId,
    turn: Schema.optional(UnconfirmedSideChatTurn),
  }),
);
export type UnconfirmedSideChatFork = typeof UnconfirmedSideChatFork.Type;
const decode = Schema.decodeOption(UnconfirmedSideChatFork);
const encode = Schema.encodeSync(UnconfirmedSideChatFork);

/** Synchronous key-value storage that outlives a reload or restart; any call may throw. */
export interface UnconfirmedSideChatForkStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

/** A side chat that has a run or a message already belongs to someone; it is not resent. */
export const sideChatHasStarted = (shell: {
  readonly latestRun: unknown;
  readonly latestUserMessageAt: unknown;
}) => shell.latestRun !== null || shell.latestUserMessageAt !== null;

export type ReusableSideChatFork =
  | { readonly _tag: "open"; readonly targetThreadId: ThreadId }
  | { readonly _tag: "reuse"; readonly fork: UnconfirmedSideChatFork };

/**
 * Per parent thread, the fork (and optional first turn) a side chat start sent without learning
 * whether it landed. The next start reuses the same command ids, or opens the thread once its
 * turn is visible, so a retry cannot double the side chat. Storage carries it across a reload;
 * what this run wrote wins, so storage that fails partway cannot bring back an older record.
 */
export function makeUnconfirmedSideChatForks(storage: () => UnconfirmedSideChatForkStorage) {
  const written = new Map<string, UnconfirmedSideChatFork | null>();
  const keyOf = (parent: ScopedThreadRef) =>
    `t3code.side-chat-unconfirmed-fork.${parent.environmentId}.${parent.threadId}`;

  const write = (parent: ScopedThreadRef, fork: UnconfirmedSideChatFork | null) => {
    const key = keyOf(parent);
    written.set(key, fork);
    try {
      if (fork === null) storage().removeItem(key);
      else storage().setItem(key, encode(fork));
    } catch {}
  };

  const read = (parent: ScopedThreadRef): UnconfirmedSideChatFork | null => {
    const key = keyOf(parent);
    if (written.has(key)) return written.get(key) ?? null;
    try {
      const stored = storage().getItem(key);
      return stored ? Option.getOrNull(decode(stored)) : null;
    } catch {
      return null;
    }
  };

  /**
   * The stored fork to reuse, or the already-started side chat to open when a previously sent
   * turn has now reached this client. A fork that started without a recorded turn is dropped.
   */
  const readReusable = (
    parent: ScopedThreadRef,
    readShell: (targetThreadId: ThreadId) => Parameters<typeof sideChatHasStarted>[0] | null,
  ): ReusableSideChatFork | null => {
    const stored = read(parent);
    if (stored === null) return null;
    const shell = readShell(stored.targetThreadId);
    if (shell === null || !sideChatHasStarted(shell)) return { _tag: "reuse", fork: stored };
    write(parent, null);
    return stored.turn === undefined
      ? null
      : { _tag: "open", targetThreadId: stored.targetThreadId };
  };

  return { write, readReusable };
}

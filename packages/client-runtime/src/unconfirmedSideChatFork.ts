import { CommandId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UnconfirmedSideChatFork = Schema.fromJsonString(
  Schema.Struct({ targetThreadId: ThreadId, commandId: CommandId }),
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

/**
 * Per parent thread, the fork a side chat start sent without learning whether it landed. The next
 * start resends the same command, so a fork the server made is reused instead of doubled.
 * Storage carries it across a reload; what this run wrote wins, so storage that fails partway
 * cannot bring back an older record.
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

  /** The stored fork, unless its side chat is known here to have started; that one is dropped. */
  const readReusable = (
    parent: ScopedThreadRef,
    readShell: (targetThreadId: ThreadId) => Parameters<typeof sideChatHasStarted>[0] | null,
  ) => {
    const stored = read(parent);
    if (stored === null) return null;
    const shell = readShell(stored.targetThreadId);
    if (shell === null || !sideChatHasStarted(shell)) return stored;
    write(parent, null);
    return null;
  };

  return { write, readReusable };
}

/**
 * A side chat's first message rides out this many lost replies, each on a new socket and
 * however long the reconnect takes. Its command id stays the same, so the server confirms the
 * exact message from its receipt instead of applying it twice.
 */
export const SIDE_CHAT_LOST_REPLY_RESENDS = 10;

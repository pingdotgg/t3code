import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

export const FORGET_SIDE_CHAT_ATTEMPT = msg("Forget this send attempt?");
export const SIDE_CHAT_UNCONFIRMED = msg(
  "Delivery is unconfirmed. The original message may still arrive.",
);
export const FORGET_SIDE_CHAT_WARNING = msg(
  "Your draft will stay here. If you forget this attempt, sending again starts a separate side chat.",
);

const UnconfirmedSideChatFork = Schema.fromJsonString(
  Schema.Struct({
    targetThreadId: ThreadId,
    commandId: CommandId,
    messageId: Schema.optional(MessageId),
  }),
);
export type UnconfirmedSideChatFork = typeof UnconfirmedSideChatFork.Type;
const decode = Schema.decodeOption(UnconfirmedSideChatFork);
const encode = Schema.encodeSync(UnconfirmedSideChatFork);

// Doubling from one second, so a storage outage of about 17 minutes is ridden out.
const MAX_DELAYED_REMOVAL_RETRIES = 10;

/** Key-value storage that outlives a reload or restart; any call may throw. */
export interface UnconfirmedSideChatForkStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void | Promise<void>;
}

export const sideChatHasStarted = (shell: {
  readonly latestRun: unknown;
  readonly latestUserMessageAt: unknown;
}) => shell.latestRun !== null || shell.latestUserMessageAt !== null;

// Draft ids survive upload retries and change when the user replaces a file, even with identical metadata.
export const sideChatTurnKey = (message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly id?: string | undefined }>;
  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
  readonly context?: OrchestrationMessageContext | undefined;
}) =>
  canonicalJsonDigest([
    message.text,
    message.draftAttachments.map(({ id }) => id),
    remapComposerContextAttachments(message.context, message.attachments, message.draftAttachments),
  ]);

/**
 * Fork-only retries share the parent's original key. Each unanswered turn has its own key so
 * sending an edited draft cannot evict the ids needed to confirm the original.
 */
export function makeUnconfirmedSideChatForks(storage: () => UnconfirmedSideChatForkStorage) {
  const written = new Map<string, UnconfirmedSideChatFork | null>();
  const removing = new Map<string, Promise<void>>();
  const keyOf = (parent: ScopedThreadRef, turnKey?: string) => {
    const key = `t3code.side-chat-unconfirmed-fork.${parent.environmentId}.${parent.threadId}`;
    return turnKey === undefined ? key : `${key}.${turnKey}`;
  };

  const persist = (key: string, removalRetries = 0): void => {
    const fork = written.get(key) ?? null;
    // A cleared fork left in storage would come back after a restart.
    const retryRemoval = () => {
      if (removalRetries === 0) return persist(key, 1);
      if (removalRetries > MAX_DELAYED_REMOVAL_RETRIES) return;
      // oxlint-disable-next-line effecttsgo/global-timers -- Clients call this outside an Effect runtime.
      setTimeout(
        () => {
          if (written.get(key) === null && !removing.has(key)) persist(key, removalRetries + 1);
        },
        1_000 * 2 ** (removalRetries - 1),
      );
    };
    try {
      if (fork !== null) return storage().setItem(key, encode(fork));
      const removal = storage().removeItem(key);
      if (removal === undefined) {
        written.delete(key);
        return;
      }
      // Expo deletes asynchronously. Mask the old value until deletion succeeds, and hold back a
      // newer fork until it settles: the deletion can erase that fork or make storing it throw.
      const settle = (removed: boolean) => {
        removing.delete(key);
        if (written.get(key) !== null) persist(key);
        else if (removed) written.delete(key);
        else retryRemoval();
      };
      removing.set(
        key,
        removal.then(
          () => settle(true),
          () => settle(false),
        ),
      );
    } catch {
      if (fork === null) retryRemoval();
    }
  };

  /** Await before sending `fork`: a pending removal of the same key delays storing it. */
  const write = (
    parent: ScopedThreadRef,
    fork: UnconfirmedSideChatFork | null,
    turnKey?: string,
  ): void | Promise<void> => {
    const key = keyOf(parent, turnKey);
    written.set(key, fork);
    return removing.get(key) ?? persist(key);
  };

  const read = (parent: ScopedThreadRef, turnKey?: string): UnconfirmedSideChatFork | null => {
    const key = keyOf(parent, turnKey);
    if (written.has(key)) return written.get(key) ?? null;
    try {
      const stored = storage().getItem(key);
      return stored ? Option.getOrNull(decode(stored)) : null;
    } catch {
      return null;
    }
  };

  const clear = (parent: ScopedThreadRef, commandId: CommandId, turnKey?: string) => {
    if (read(parent, turnKey)?.commandId === commandId) write(parent, null, turnKey);
  };

  const readReusable = (
    parent: ScopedThreadRef,
    readShell: (targetThreadId: ThreadId) => Parameters<typeof sideChatHasStarted>[0] | null,
    turnKey?: string,
  ) => {
    if (turnKey !== undefined) {
      const turn = read(parent, turnKey);
      if (turn?.messageId !== undefined) return turn;
    }
    const stored = read(parent);
    if (stored === null) return null;
    const shell = readShell(stored.targetThreadId);
    if (shell === null || !sideChatHasStarted(shell)) return stored;
    write(parent, null);
    return null;
  };

  return { write, clear, readReusable };
}

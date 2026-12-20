import {
  canonicalJsonDigest,
  CommandId,
  isRuntimeModeAbove,
  MessageId,
  type OrchestrationMessageContext,
  type RuntimeMode,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { presentThreadShell } from "./state/models.ts";
import type { createOrchestrationEnvironmentAtoms } from "./state/orchestration.ts";
import { awaitAtomResult } from "./state/runtime.ts";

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

// Another client could lower permissions further between a retry's read and its write.
export function sideChatRuntimeMode(selected: RuntimeMode, current: RuntimeMode, retry: boolean) {
  if (!retry) return selected;
  return isRuntimeModeAbove(current, selected) ? null : current;
}

/** A fresh family read gives the current permissions even when the local shell is partial or stale. */
export const readSideChatForRetry = <E>(
  registry: AtomRegistry.AtomRegistry,
  orchestration: Pick<
    ReturnType<typeof createOrchestrationEnvironmentAtoms<never, E>>,
    "threadFamily"
  >,
  { environmentId, threadId }: ScopedThreadRef,
) =>
  awaitAtomResult(registry, orchestration.threadFamily({ environmentId, input: { threadId } }), {
    refresh: true,
  }).pipe(
    Effect.map(({ threads }) => {
      const target = threads.find((thread) => thread.id === threadId && thread.archivedAt === null);
      return target ? presentThreadShell(environmentId, target) : ("removed" as const);
    }),
    Effect.timeout(2_000),
    Effect.orElseSucceed(() => null),
    Effect.runPromise,
  );

/**
 * Fork-only retries share the parent's original key. Each unanswered turn has its own key so
 * sending an edited draft cannot evict the command and message ids needed to replay the original.
 */
export function makeUnconfirmedSideChatForks(storage: () => UnconfirmedSideChatForkStorage) {
  const written = new Map<string, UnconfirmedSideChatFork | null>();
  const keyOf = (parent: ScopedThreadRef, turnKey?: string) => {
    const key = `t3code.side-chat-unconfirmed-fork.${parent.environmentId}.${parent.threadId}`;
    return turnKey === undefined ? key : `${key}.${turnKey}`;
  };

  const write = (
    parent: ScopedThreadRef,
    fork: UnconfirmedSideChatFork | null,
    turnKey?: string,
  ) => {
    const key = keyOf(parent, turnKey);
    written.set(key, fork);
    try {
      if (fork !== null) return storage().setItem(key, encode(fork));
      // Expo deletes asynchronously. Mask the old value until deletion succeeds.
      void Promise.resolve(storage().removeItem(key)).then(
        () => {
          if (written.get(key) === null) written.delete(key);
        },
        () => undefined,
      );
    } catch {}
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

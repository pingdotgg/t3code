import { CommandId, MessageId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";

const UnconfirmedSideChatTurn = Schema.Struct({
  commandId: CommandId,
  messageId: MessageId,
  payloadKey: Schema.optional(Schema.String),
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

const hashString = (value: string, seed: number) => {
  let hash = seed >>> 0;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(entry).sort()) {
      sorted[key] = (entry as Record<string, unknown>)[key];
    }
    return sorted;
  }) ?? "";

/** Compact synchronous digest of a side chat's submitted payload for retry matching. */
export const sideChatTurnKey = (payload: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
  readonly context?: unknown;
}) => {
  const raw = canonicalJson([payload.text, payload.attachments, payload.context ?? null]);
  return `${raw.length}:${hashString(raw, 0x811c9dc5)}${hashString(raw, 0x9e3779b9)}`;
};

type ThreadFamilyResult = AsyncResult.AsyncResult<
  { readonly threads: ReadonlyArray<{ readonly id: ThreadId; readonly archivedAt: unknown }> },
  unknown
>;

/** Asks the server whether a thread is gone or archived; returns false on transient failures. */
export function confirmThreadRemovedViaFamily(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly familyAtom: Atom.Atom<ThreadFamilyResult>;
  readonly targetThreadId: ThreadId;
  readonly timeoutMs?: number;
}): Promise<boolean> {
  const isRemoved = (result: ThreadFamilyResult) =>
    AsyncResult.isSuccess(result) &&
    !result.value.threads.some(
      (thread) => thread.id === input.targetThreadId && thread.archivedAt === null,
    );
  return Effect.callback<boolean>((resume) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    let unsubscribeWhenReady = false;
    const finish = (removed: boolean) => {
      if (settled) return;
      settled = true;
      if (unsubscribe === null) unsubscribeWhenReady = true;
      else unsubscribe();
      resume(Effect.succeed(removed));
    };
    const check = (result: ThreadFamilyResult) => {
      if (!result.waiting && AsyncResult.isSuccess(result)) finish(isRemoved(result));
      else if (!result.waiting && AsyncResult.isFailure(result)) finish(false);
    };
    unsubscribe = input.registry.subscribe(input.familyAtom, check);
    if (unsubscribeWhenReady) {
      unsubscribe();
      return;
    }
    check(input.registry.get(input.familyAtom));
    return Effect.sync(() => {
      settled = true;
      unsubscribe?.();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: input.timeoutMs ?? 2_000,
      orElse: () => Effect.succeed(false),
    }),
    Effect.runPromise,
  );
}

/**
 * Per parent thread, the fork (and optional first turn) a side chat start sent without learning
 * whether it landed. The next matching retry reuses the same command ids so the server deduplicates
 * both the fork and the turn by receipt instead of doubling them. Storage carries it across a
 * reload; what this run wrote wins, so storage that fails partway cannot bring back an older record.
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

  const clear = (parent: ScopedThreadRef, commandId: CommandId) => {
    if (read(parent)?.commandId === commandId) write(parent, null);
  };

  /**
   * The stored fork to reuse for this submission, or null when none applies. Drops records whose
   * target is confirmed archived/removed, or fork-only records whose side chat already started.
   */
  const readReusable = (
    parent: ScopedThreadRef,
    readShell: (
      targetThreadId: ThreadId,
    ) => (Parameters<typeof sideChatHasStarted>[0] & { readonly archivedAt?: unknown }) | null,
    options?: {
      readonly payloadKey?: string;
      readonly isRemoved?: (targetThreadId: ThreadId) => boolean;
    },
  ): UnconfirmedSideChatFork | null => {
    const stored = read(parent);
    if (stored === null) return null;
    if (stored.turn !== undefined) {
      if (options?.payloadKey === undefined || stored.turn.payloadKey !== options.payloadKey) {
        return null;
      }
    }
    const shell = readShell(stored.targetThreadId);
    if (
      shell?.archivedAt != null ||
      (shell === null && options?.isRemoved?.(stored.targetThreadId) === true)
    ) {
      clear(parent, stored.commandId);
      return null;
    }
    if (stored.turn === undefined && shell !== null && sideChatHasStarted(shell)) {
      clear(parent, stored.commandId);
      return null;
    }
    return stored;
  };

  return { read, write, clear, readReusable };
}

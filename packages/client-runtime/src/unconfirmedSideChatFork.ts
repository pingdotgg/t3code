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

const UnconfirmedSideChatForkEntry = Schema.Struct({
  targetThreadId: ThreadId,
  commandId: CommandId,
  turn: Schema.optional(UnconfirmedSideChatTurn),
});
export type UnconfirmedSideChatFork = typeof UnconfirmedSideChatForkEntry.Type;
const UnconfirmedSideChatForkList = Schema.fromJsonString(
  Schema.Union([Schema.Array(UnconfirmedSideChatForkEntry), UnconfirmedSideChatForkEntry]),
);
const decode = Schema.decodeOption(UnconfirmedSideChatForkList);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Array(UnconfirmedSideChatForkEntry)));

const MAX_UNCONFIRMED_FORKS = 4;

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

const canonicalJson = (
  value: unknown,
  normalize?: (key: string, entry: unknown) => unknown,
): string =>
  JSON.stringify(value, (key, raw: unknown) => {
    const entry = normalize ? normalize(key, raw) : raw;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const sorted: Record<string, unknown> = {};
    for (const field of Object.keys(entry).sort()) {
      sorted[field] = (entry as Record<string, unknown>)[field];
    }
    return sorted;
  }) ?? "";

/** Compact synchronous digest of a side chat's submitted payload for retry matching. */
export const sideChatTurnKey = (payload: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
  readonly context?: unknown;
}) => {
  // Server upload IDs change across re-uploads, so key attachments by content fields and position.
  const attachmentIds = new Map<string, string>();
  const attachments = payload.attachments.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const { id, ...rest } = entry as Record<string, unknown>;
    if (typeof id === "string") attachmentIds.set(id, `#${index}`);
    return rest;
  });
  const raw = canonicalJson([payload.text, attachments, payload.context ?? null], (key, entry) =>
    key === "attachmentId" && typeof entry === "string"
      ? (attachmentIds.get(entry) ?? entry)
      : entry,
  );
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
  const written = new Map<string, ReadonlyArray<UnconfirmedSideChatFork>>();
  const keyOf = (parent: ScopedThreadRef) =>
    `t3code.side-chat-unconfirmed-fork.${parent.environmentId}.${parent.threadId}`;

  const saveList = (parent: ScopedThreadRef, list: ReadonlyArray<UnconfirmedSideChatFork>) => {
    const key = keyOf(parent);
    written.set(key, list);
    try {
      if (list.length === 0) storage().removeItem(key);
      else storage().setItem(key, encode([...list]));
    } catch {}
  };

  const readList = (parent: ScopedThreadRef): ReadonlyArray<UnconfirmedSideChatFork> => {
    const key = keyOf(parent);
    const cached = written.get(key);
    if (cached !== undefined) return cached;
    try {
      const stored = storage().getItem(key);
      if (!stored) return [];
      const decoded = Option.getOrNull(decode(stored));
      if (decoded === null) return [];
      return "targetThreadId" in decoded ? [decoded] : decoded;
    } catch {
      return [];
    }
  };

  const read = (parent: ScopedThreadRef): UnconfirmedSideChatFork | null =>
    readList(parent).at(-1) ?? null;

  const write = (parent: ScopedThreadRef, fork: UnconfirmedSideChatFork | null) => {
    if (fork === null) {
      saveList(parent, []);
      return;
    }
    const next = [...readList(parent).filter((entry) => entry.commandId !== fork.commandId), fork];
    while (next.length > MAX_UNCONFIRMED_FORKS) {
      const forkOnlyIndex = next.findIndex((entry) => entry.turn === undefined);
      next.splice(forkOnlyIndex >= 0 ? forkOnlyIndex : 0, 1);
    }
    saveList(parent, next);
  };

  const clear = (parent: ScopedThreadRef, commandId: CommandId) => {
    const list = readList(parent);
    const next = list.filter((entry) => entry.commandId !== commandId);
    if (next.length !== list.length) saveList(parent, next);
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
    const list = readList(parent);
    if (list.length === 0) return null;
    const kept: Array<UnconfirmedSideChatFork> = [];
    for (const entry of list) {
      const shell = readShell(entry.targetThreadId);
      const removed =
        shell?.archivedAt != null ||
        (shell === null && options?.isRemoved?.(entry.targetThreadId) === true);
      const startedForkOnly =
        entry.turn === undefined && shell !== null && sideChatHasStarted(shell);
      if (!removed && !startedForkOnly) kept.push(entry);
    }
    if (kept.length !== list.length) saveList(parent, kept);
    if (options?.payloadKey !== undefined) {
      for (let i = kept.length - 1; i >= 0; i -= 1) {
        const entry = kept[i];
        if (entry?.turn?.payloadKey === options.payloadKey) return entry;
      }
    }
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const entry = kept[i];
      if (entry !== undefined && entry.turn === undefined) return entry;
    }
    return null;
  };

  return { read, write, clear, readReusable };
}

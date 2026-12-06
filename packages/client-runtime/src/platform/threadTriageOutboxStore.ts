import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export const PendingThreadTriage = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  commandId: CommandId,
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("settle") }),
    Schema.Struct({ type: Schema.Literal("snooze"), snoozedUntil: Schema.String }),
  ]),
  queuedAt: Schema.DateTimeUtcFromString,
  /** The thread as the user saw it; if it shows otherwise on reconnect, the change is dropped. */
  seen: Schema.String,
});
export type PendingThreadTriage = typeof PendingThreadTriage.Type;
export type PendingThreadTriages = ReadonlyArray<PendingThreadTriage>;

export const SuspendedThreadTriage = Schema.Struct({
  token: Schema.String,
  entry: PendingThreadTriage,
  suspendedAt: Schema.DateTimeUtcFromString,
});
export type SuspendedThreadTriage = typeof SuspendedThreadTriage.Type;

export interface ThreadTriageOutboxHoldLock {
  /** Acquires a cross-tab/process lock for an active hold and returns a release callback. */
  readonly acquire: (token: string) => Effect.Effect<() => void>;
  /** True while this or another live tab/process still owns `hold`. */
  readonly isHeld: (hold: SuspendedThreadTriage) => Effect.Effect<boolean>;
}

export interface ThreadTriageOutboxStoreOptions {
  /**
   * Separate raw storage for restore holds so older clients writing only `{ entries }` to the
   * main storage key cannot erase holds from a newer tab.
   */
  readonly holds?: {
    readonly read: () => string | null;
    readonly write: (value: string | null) => void;
  };
  /** Cross-tab/process liveness lock for holds; defaults to in-process tracking. */
  readonly holdLock?: ThreadTriageOutboxHoldLock;
}

const StoredEntries = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Array(PendingThreadTriage),
  }),
);
const StoredHolds = Schema.fromJsonString(
  Schema.Struct({
    holds: Schema.Array(SuspendedThreadTriage),
  }),
);
const StoredCombined = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Array(PendingThreadTriage),
    holds: Schema.optional(Schema.Array(SuspendedThreadTriage)),
  }),
);
const decodeEntries = Schema.decodeUnknownExit(StoredEntries);
const encodeEntries = Schema.encodeSync(StoredEntries);
const decodeHolds = Schema.decodeUnknownExit(StoredHolds);
const encodeHolds = Schema.encodeSync(StoredHolds);
const decodeCombined = Schema.decodeUnknownExit(StoredCombined);
const encodeCombined = Schema.encodeSync(StoredCombined);

const sameThread = (
  left: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  right: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
) => left.environmentId === right.environmentId && left.threadId === right.threadId;

const readEntriesOnly = (raw: string | null): PendingThreadTriages => {
  const decoded = raw === null ? undefined : decodeEntries(raw);
  return decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value.entries : [];
};

const readHoldsOnly = (raw: string | null): ReadonlyArray<SuspendedThreadTriage> => {
  const decoded = raw === null ? undefined : decodeHolds(raw);
  return decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value.holds : [];
};

const readCombinedState = (raw: string | null) => {
  const decoded = raw === null ? undefined : decodeCombined(raw);
  if (decoded !== undefined && Exit.isSuccess(decoded)) {
    return {
      entries: decoded.value.entries as PendingThreadTriages,
      holds: (decoded.value.holds ?? []) as ReadonlyArray<SuspendedThreadTriage>,
    };
  }
  return {
    entries: readEntriesOnly(raw),
    holds: [] as ReadonlyArray<SuspendedThreadTriage>,
  };
};

const writeCombinedState = (
  entries: PendingThreadTriages,
  holds: ReadonlyArray<SuspendedThreadTriage>,
) => encodeCombined(holds.length === 0 ? { entries } : { entries, holds });

const defaultHoldLock = (): ThreadTriageOutboxHoldLock => {
  const activeTokens = new Set<string>();
  return {
    acquire: (token) =>
      Effect.sync(() => {
        activeTokens.add(token);
        return () => {
          activeTokens.delete(token);
        };
      }),
    isHeld: (hold) => Effect.sync(() => activeTokens.has(hold.token)),
  };
};

export class ThreadTriageOutboxStorageError extends Schema.TaggedError<ThreadTriageOutboxStorageError>()(
  "ThreadTriageOutboxStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not save the change for later sync.";
  }
}

/**
 * Settle and snooze taken while an environment is offline, kept apart from the environment
 * cache so clearing the cache does not drop them. Removing the environment does.
 */
export interface ThreadTriageOutboxStoreShape {
  /** Stores `change(stored)` in one step and returns it. Returning `stored` itself only reads. */
  readonly update: (
    change: (stored: PendingThreadTriages) => PendingThreadTriages,
  ) => Effect.Effect<PendingThreadTriages, ThreadTriageOutboxStorageError>;
  readonly clearEnvironment: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, ThreadTriageOutboxStorageError>;
  /** Captures stored pending command and hold tokens for a thread before dispatching a decision. */
  readonly capturePending: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly actionTypes?: ReadonlyArray<PendingThreadTriage["action"]["type"]>;
  }) => Effect.Effect<
    { readonly commandId: CommandId | undefined; readonly holdTokens: ReadonlyArray<string> },
    ThreadTriageOutboxStorageError
  >;
  /** Acquires the liveness lock for `token` before persisting a suspension. */
  readonly acquireHoldLock: (token: string) => Effect.Effect<() => void>;
  /**
   * Moves matching queued entries into durable hold storage under `token` while an always-sent
   * command is in flight, returning pre-existing matching hold tokens superseded by it.
   */
  readonly suspend: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly actionTypes: ReadonlyArray<PendingThreadTriage["action"]["type"]>;
    readonly token: string;
    readonly suspendedAt: DateTime.Utc;
  }) => Effect.Effect<
    {
      readonly entries: PendingThreadTriages;
      readonly removed: PendingThreadTriage | undefined;
      readonly supersededHoldTokens: ReadonlyArray<string>;
    },
    ThreadTriageOutboxStorageError
  >;
  /** Releases `token` and restores its durably held entry while `token` is held and the slot is empty. */
  readonly restore: (input: {
    readonly token: string;
  }) => Effect.Effect<
    { readonly entries: PendingThreadTriages; readonly restored: boolean },
    ThreadTriageOutboxStorageError
  >;
  /** Lists persisted holds for `environmentId` whose owning tab/process is no longer live. */
  readonly listAbandonedHolds: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<ReadonlyArray<SuspendedThreadTriage>, ThreadTriageOutboxStorageError>;
  /** True while `token` is still persisted and not held by any live tab/process. */
  readonly isAbandonedHold: (
    token: string,
  ) => Effect.Effect<boolean, ThreadTriageOutboxStorageError>;
  /** Drops `token` from hold storage without modifying `entries`. */
  readonly discardHold: (
    token: string,
  ) => Effect.Effect<PendingThreadTriages, ThreadTriageOutboxStorageError>;
  /** Forgets `commandId` if still stored and clears only the captured `holdTokens`. */
  readonly settleDecision: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly commandId?: CommandId | undefined;
    readonly holdTokens?: ReadonlyArray<string> | undefined;
  }) => Effect.Effect<PendingThreadTriages, ThreadTriageOutboxStorageError>;
}

/**
 * `modify` replaces the stored text with `next(stored)`, or keeps it when that is null. Text that
 * no longer decodes reads as empty.
 */
export function makeThreadTriageOutboxStore(
  modify: (
    next: (stored: string | null) => string | null,
  ) => Effect.Effect<void, ThreadTriageOutboxStorageError>,
  options?: ThreadTriageOutboxStoreOptions,
): ThreadTriageOutboxStoreShape {
  // Platforms whose `modify` reads and writes in separate steps rely on this to not interleave.
  const lock = Semaphore.makeUnsafe(1);
  const holdLock = options?.holdLock ?? defaultHoldLock();
  const splitHolds = options?.holds;

  const readState = (raw: string | null) => {
    if (splitHolds === undefined) {
      return { ...readCombinedState(raw), hadInlineHolds: false };
    }
    const { entries, holds: inlineHolds } = readCombinedState(raw);
    const separateHolds = readHoldsOnly(splitHolds.read());
    if (inlineHolds.length === 0) {
      return { entries, holds: separateHolds, hadInlineHolds: false };
    }
    const seenTokens = new Set(separateHolds.map((hold) => hold.token));
    return {
      entries,
      holds: [...separateHolds, ...inlineHolds.filter((hold) => !seenTokens.has(hold.token))],
      hadInlineHolds: true,
    };
  };

  const runStateChange = <A>(
    change: (state: {
      readonly entries: PendingThreadTriages;
      readonly holds: ReadonlyArray<SuspendedThreadTriage>;
    }) => {
      readonly entries: PendingThreadTriages;
      readonly holds: ReadonlyArray<SuspendedThreadTriage>;
      readonly entriesChanged: boolean;
      readonly holdsChanged: boolean;
      readonly holdsFirst?: boolean;
      readonly value: A;
    },
  ): Effect.Effect<A, ThreadTriageOutboxStorageError> =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        let output!: A;
        let deferredHoldsWrite: string | null | undefined;
        return modify((raw) => {
          const current = readState(raw);
          const next = change(current);
          output = next.value;
          if (!next.entriesChanged && !next.holdsChanged) return null;
          if (splitHolds === undefined) {
            return writeCombinedState(next.entries, next.holds);
          }
          const encodedHolds = next.holds.length === 0 ? null : encodeHolds({ holds: next.holds });
          if (next.holdsChanged && next.holdsFirst) {
            // Write the hold before removing from entries so a crash mid-way cannot drop the entry.
            splitHolds.write(encodedHolds);
          } else if (next.holdsChanged) {
            deferredHoldsWrite = encodedHolds;
          }
          return next.entriesChanged || (current.hadInlineHolds && next.holdsChanged)
            ? encodeEntries({ entries: next.entries })
            : null;
        }).pipe(
          Effect.flatMap(() =>
            deferredHoldsWrite === undefined || splitHolds === undefined
              ? Effect.void
              : Effect.try({
                  try: () => splitHolds.write(deferredHoldsWrite!),
                  catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
                }),
          ),
          Effect.map(() => output),
        );
      }),
    );

  const readAllHolds = () =>
    runStateChange(({ entries, holds }) => ({
      entries,
      holds,
      entriesChanged: false,
      holdsChanged: false,
      value: holds,
    }));

  const update: ThreadTriageOutboxStoreShape["update"] = (change) =>
    runStateChange(({ entries, holds }) => {
      const result = change(entries);
      if (result === entries) {
        return { entries, holds, entriesChanged: false, holdsChanged: false, value: result };
      }
      const nextHolds = holds.filter(
        (hold) =>
          entries.find((entry) => sameThread(entry, hold.entry))?.commandId ===
          result.find((entry) => sameThread(entry, hold.entry))?.commandId,
      );
      return {
        entries: result,
        holds: nextHolds,
        entriesChanged: true,
        holdsChanged: nextHolds.length !== holds.length,
        value: result,
      };
    });

  return {
    update,
    clearEnvironment: (environmentId) =>
      runStateChange(({ entries, holds }) => {
        const nextEntries = entries.filter((entry) => entry.environmentId !== environmentId);
        const nextHolds = holds.filter((hold) => hold.entry.environmentId !== environmentId);
        return {
          entries: nextEntries,
          holds: nextHolds,
          entriesChanged: nextEntries.length !== entries.length,
          holdsChanged: nextHolds.length !== holds.length,
          value: undefined,
        };
      }),
    capturePending: ({ environmentId, threadId, actionTypes }) =>
      runStateChange(({ entries, holds }) => {
        const target = { environmentId, threadId };
        const commandId = entries.find((entry) => sameThread(entry, target))?.commandId;
        const holdTokens = holds
          .filter(
            (hold) =>
              sameThread(hold.entry, target) &&
              (actionTypes === undefined || actionTypes.includes(hold.entry.action.type)),
          )
          .map((hold) => hold.token);
        return {
          entries,
          holds,
          entriesChanged: false,
          holdsChanged: false,
          value: { commandId, holdTokens },
        };
      }),
    acquireHoldLock: (token) => holdLock.acquire(token),
    suspend: ({ environmentId, threadId, actionTypes, token, suspendedAt }) =>
      runStateChange<{
        readonly entries: PendingThreadTriages;
        readonly removed: PendingThreadTriage | undefined;
        readonly supersededHoldTokens: ReadonlyArray<string>;
      }>(({ entries, holds }) => {
        const target = { environmentId, threadId };
        const matchingHolds = holds
          .filter(
            (hold) =>
              sameThread(hold.entry, target) && actionTypes.includes(hold.entry.action.type),
          )
          .map((hold) => hold.token);
        const matches = (entry: PendingThreadTriage) =>
          sameThread(entry, target) && actionTypes.includes(entry.action.type);
        const removed = entries.find(matches);
        if (removed === undefined) {
          return {
            entries,
            holds,
            entriesChanged: false,
            holdsChanged: false,
            value: { entries, removed: undefined, supersededHoldTokens: matchingHolds },
          };
        }
        const nextEntries = entries.filter((entry) => !matches(entry));
        const nextHolds = [...holds, { token, entry: removed, suspendedAt }];
        return {
          entries: nextEntries,
          holds: nextHolds,
          entriesChanged: true,
          holdsChanged: true,
          holdsFirst: true,
          value: {
            entries: nextEntries,
            removed,
            supersededHoldTokens: [...matchingHolds, token],
          },
        };
      }),
    restore: ({ token }) =>
      runStateChange<{ readonly entries: PendingThreadTriages; readonly restored: boolean }>(
        ({ entries, holds }) => {
          const hold = holds.find((candidate) => candidate.token === token);
          if (hold === undefined) {
            return {
              entries,
              holds,
              entriesChanged: false,
              holdsChanged: false,
              value: { entries, restored: false },
            };
          }
          const nextHolds = holds.filter((candidate) => candidate.token !== token);
          const hasEntry = entries.some((current) => sameThread(current, hold.entry));
          if (!hasEntry) {
            const nextEntries = [...entries, hold.entry];
            return {
              entries: nextEntries,
              holds: nextHolds,
              entriesChanged: true,
              holdsChanged: true,
              value: { entries: nextEntries, restored: true },
            };
          }
          return {
            entries,
            holds: nextHolds,
            entriesChanged: false,
            holdsChanged: true,
            value: { entries, restored: false },
          };
        },
      ),
    listAbandonedHolds: Effect.fn("ThreadTriageOutboxStore.listAbandonedHolds")(
      function* (environmentId) {
        const candidates = (yield* readAllHolds()).filter(
          (hold) => hold.entry.environmentId === environmentId,
        );
        if (candidates.length === 0) return [];
        const abandoned: Array<SuspendedThreadTriage> = [];
        for (const hold of candidates) {
          if (!(yield* holdLock.isHeld(hold))) {
            abandoned.push(hold);
          }
        }
        return abandoned;
      },
    ),
    isAbandonedHold: Effect.fn("ThreadTriageOutboxStore.isAbandonedHold")(function* (token) {
      const hold = (yield* readAllHolds()).find((candidate) => candidate.token === token);
      if (hold === undefined) return false;
      return !(yield* holdLock.isHeld(hold));
    }),
    discardHold: (token) =>
      runStateChange(({ entries, holds }) => {
        const nextHolds = holds.filter((hold) => hold.token !== token);
        return {
          entries,
          holds: nextHolds,
          entriesChanged: false,
          holdsChanged: nextHolds.length !== holds.length,
          value: entries,
        };
      }),
    settleDecision: ({ environmentId, threadId, commandId, holdTokens }) =>
      runStateChange(({ entries, holds }) => {
        const target = { environmentId, threadId };
        const hasCommand =
          commandId !== undefined && entries.some((entry) => entry.commandId === commandId);
        const nextEntries = hasCommand
          ? entries.filter((entry) => entry.commandId !== commandId)
          : entries;
        const tokens =
          holdTokens !== undefined && holdTokens.length > 0 ? new Set(holdTokens) : null;
        const nextHolds =
          tokens === null
            ? holds
            : holds.filter((hold) => !(sameThread(hold.entry, target) && tokens.has(hold.token)));
        return {
          entries: nextEntries,
          holds: nextHolds,
          entriesChanged: hasCommand,
          holdsChanged: nextHolds.length !== holds.length,
          value: nextEntries,
        };
      }),
  };
}

export class ThreadTriageOutboxStore extends Context.Reference<ThreadTriageOutboxStoreShape>(
  "@t3tools/client-runtime/state/ThreadTriageOutboxStore",
  {
    defaultValue: () => {
      let value: string | null = null;
      return makeThreadTriageOutboxStore((next) =>
        Effect.sync(() => {
          value = next(value) ?? value;
        }),
      );
    },
  },
) {}

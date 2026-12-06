import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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
  /**
   * Remaining milliseconds until `hold` should be rechecked (e.g., fallback lease expiry or
   * another tab's Web Lock retry). Returns `0` when already unheld and `undefined` only when
   * owned locally without needing a recheck timer.
   */
  readonly nextRecheckDelayMs?: (hold: SuspendedThreadTriage) => Effect.Effect<number | undefined>;
  /** Cleans up any lock metadata (such as fallback lease markers) after a hold is removed. */
  readonly cleanup?: (token: string) => void;
}

export interface ThreadTriageOutboxStoreOptions {
  /**
   * Separate per-token storage for restore holds so older clients writing only `{ entries }`
   * cannot erase holds and concurrent tabs without Web Locks cannot overwrite each other's holds.
   */
  readonly holds?: {
    readonly list: () => ReadonlyArray<string>;
    readonly put: (token: string, value: string) => void;
    readonly remove: (token: string) => void;
  };
  /** Cross-tab/process liveness lock for holds; defaults to in-process tracking. */
  readonly holdLock?: ThreadTriageOutboxHoldLock;
  /** Optional cross-tab mutex wrapping each state read and write pass. */
  readonly withStorageLock?: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

const StoredEntries = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Array(PendingThreadTriage),
  }),
);
const StoredHold = Schema.fromJsonString(SuspendedThreadTriage);
const StoredCombined = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Array(PendingThreadTriage),
    holds: Schema.optional(Schema.Array(SuspendedThreadTriage)),
  }),
);
const decodeEntries = Schema.decodeUnknownExit(StoredEntries);
const encodeEntries = Schema.encodeSync(StoredEntries);
const decodeHold = Schema.decodeUnknownExit(StoredHold);
const encodeHold = Schema.encodeSync(StoredHold);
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

const readKeyedHolds = (rawHolds: ReadonlyArray<string>): ReadonlyArray<SuspendedThreadTriage> => {
  const holds: Array<SuspendedThreadTriage> = [];
  const seenTokens = new Set<string>();
  for (const raw of rawHolds) {
    const decoded = decodeHold(raw);
    if (Exit.isSuccess(decoded) && !seenTokens.has(decoded.value.token)) {
      seenTokens.add(decoded.value.token);
      holds.push(decoded.value);
    }
  }
  holds.sort(
    (left, right) =>
      DateTime.toEpochMillis(left.suspendedAt) - DateTime.toEpochMillis(right.suspendedAt),
  );
  return holds;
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
    {
      readonly commandId: CommandId | undefined;
      readonly holdTokens: ReadonlyArray<string>;
      readonly holdCommandIds: ReadonlyArray<CommandId>;
    },
    ThreadTriageOutboxStorageError
  >;
  /**
   * Atomically removes matching queued entries while capturing any pre-existing matching holds
   * (and their command ids) for cleanup once the cancelling command succeeds.
   */
  readonly cancelPending: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly actionTypes: ReadonlyArray<PendingThreadTriage["action"]["type"]>;
  }) => Effect.Effect<
    {
      readonly entries: PendingThreadTriages;
      readonly removed: PendingThreadTriage | undefined;
      readonly supersededHoldTokens: ReadonlyArray<string>;
      readonly supersededCommandIds: ReadonlyArray<CommandId>;
    },
    ThreadTriageOutboxStorageError
  >;
  /** True while any live tab/process owns a hold for this queued command. */
  readonly isCommandHeld: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
  }) => Effect.Effect<boolean, ThreadTriageOutboxStorageError>;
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
      readonly supersededCommandIds: ReadonlyArray<CommandId>;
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
  /**
   * Delay in milliseconds until the earliest time-leased hold for `environmentId` expires and
   * should be rechecked, or `undefined` if no skipped hold waits on a fallback lease.
   */
  readonly nextHoldRecheckDelayMs: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<number | undefined, ThreadTriageOutboxStorageError>;
  /** True while `token` is still persisted and not held by any live tab/process. */
  readonly isAbandonedHold: (
    token: string,
  ) => Effect.Effect<boolean, ThreadTriageOutboxStorageError>;
  /** Drops `token` from hold storage without modifying `entries`. */
  readonly discardHold: (
    token: string,
  ) => Effect.Effect<PendingThreadTriages, ThreadTriageOutboxStorageError>;
  /** Forgets matching queued commands and clears captured holds plus any co-owned holds for them. */
  readonly settleDecision: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly commandId?: CommandId | undefined;
    readonly commandIds?: ReadonlyArray<CommandId> | undefined;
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
  const withStorageLock =
    options?.withStorageLock ?? (<A, E>(effect: Effect.Effect<A, E>) => effect);

  const sameHeldCommand = (left: SuspendedThreadTriage, right: SuspendedThreadTriage) =>
    sameThread(left.entry, right.entry) && left.entry.commandId === right.entry.commandId;

  const readState = (raw: string | null) => {
    if (splitHolds === undefined) {
      return {
        ...readCombinedState(raw),
        hadInlineHolds: false,
        separateTokens: new Set<string>(),
      };
    }
    const { entries, holds: inlineHolds } = readCombinedState(raw);
    const separateHolds = readKeyedHolds(splitHolds.list());
    const separateTokens = new Set(separateHolds.map((hold) => hold.token));
    if (inlineHolds.length === 0) {
      return { entries, holds: separateHolds, hadInlineHolds: false, separateTokens };
    }
    return {
      entries,
      holds: [...separateHolds, ...inlineHolds.filter((hold) => !separateTokens.has(hold.token))],
      hadInlineHolds: true,
      separateTokens,
    };
  };

  const applySplitHoldsDelta = (
    removedTokens: ReadonlySet<string>,
    addedHolds: ReadonlyArray<SuspendedThreadTriage>,
  ) => {
    if (splitHolds === undefined) return;
    for (const hold of addedHolds) {
      splitHolds.put(hold.token, encodeHold(hold));
    }
    for (const token of removedTokens) {
      splitHolds.remove(token);
    }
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
      withStorageLock(
        Effect.suspend(() => {
          let output!: A;
          let removedHoldTokens: ReadonlyArray<string> = [];
          let deferredHoldsDelta:
            | {
                readonly removedTokens: ReadonlySet<string>;
                readonly addedHolds: ReadonlyArray<SuspendedThreadTriage>;
              }
            | undefined;
          return modify((raw) => {
            const current = readState(raw);
            const next = change(current);
            output = next.value;
            removedHoldTokens = [];
            deferredHoldsDelta = undefined;
            if (!next.entriesChanged && !next.holdsChanged) return null;
            const nextTokens = next.holdsChanged
              ? new Set(next.holds.map((hold) => hold.token))
              : undefined;
            const removedTokens =
              nextTokens === undefined
                ? new Set<string>()
                : new Set(
                    current.holds
                      .filter((hold) => !nextTokens.has(hold.token))
                      .map((hold) => hold.token),
                  );
            removedHoldTokens = [...removedTokens];
            if (splitHolds === undefined) {
              return writeCombinedState(next.entries, next.holds);
            }
            if (next.holdsChanged) {
              // Include inline holds being migrated into the separate holds key.
              const addedHolds = next.holds.filter(
                (hold) => !current.separateTokens.has(hold.token),
              );
              if (next.holdsFirst) {
                // Write the hold before removing from entries so a crash mid-way cannot drop the entry.
                applySplitHoldsDelta(removedTokens, addedHolds);
              } else {
                if (current.hadInlineHolds && addedHolds.length > 0) {
                  applySplitHoldsDelta(new Set(), addedHolds);
                }
                const remainingAdded = current.hadInlineHolds ? [] : addedHolds;
                if (removedTokens.size > 0 || remainingAdded.length > 0) {
                  deferredHoldsDelta = { removedTokens, addedHolds: remainingAdded };
                }
              }
            }
            return next.entriesChanged || (current.hadInlineHolds && next.holdsChanged)
              ? encodeEntries({ entries: next.entries })
              : null;
          }).pipe(
            Effect.flatMap(() =>
              deferredHoldsDelta === undefined || splitHolds === undefined
                ? Effect.void
                : Effect.try({
                    try: () =>
                      applySplitHoldsDelta(
                        deferredHoldsDelta!.removedTokens,
                        deferredHoldsDelta!.addedHolds,
                      ),
                    catch: (cause) => new ThreadTriageOutboxStorageError({ cause }),
                  }),
            ),
            Effect.tap(() =>
              Effect.sync(() => {
                if (holdLock.cleanup === undefined) return;
                for (const token of removedHoldTokens) {
                  holdLock.cleanup(token);
                }
              }),
            ),
            Effect.map(() => output),
          );
        }),
      ),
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
        const matches = (entry: PendingThreadTriage) =>
          sameThread(entry, target) &&
          (actionTypes === undefined || actionTypes.includes(entry.action.type));
        const commandId = entries.find(matches)?.commandId;
        const matchingHolds = holds.filter((hold) => matches(hold.entry));
        const holdTokens = matchingHolds.map((hold) => hold.token);
        const holdCommandIds = [...new Set(matchingHolds.map((hold) => hold.entry.commandId))];
        return {
          entries,
          holds,
          entriesChanged: false,
          holdsChanged: false,
          value: { commandId, holdTokens, holdCommandIds },
        };
      }),
    cancelPending: ({ environmentId, threadId, actionTypes }) =>
      runStateChange(({ entries, holds }) => {
        const target = { environmentId, threadId };
        const matches = (entry: PendingThreadTriage) =>
          sameThread(entry, target) && actionTypes.includes(entry.action.type);
        const removed = entries.find(matches);
        const nextEntries = removed ? entries.filter((entry) => !matches(entry)) : entries;
        const matchingHolds = holds.filter((hold) => matches(hold.entry));
        const supersededHoldTokens = matchingHolds.map((hold) => hold.token);
        const supersededCommandIds = [
          ...new Set([
            ...matchingHolds.map((hold) => hold.entry.commandId),
            ...(removed !== undefined ? [removed.commandId] : []),
          ]),
        ];
        const nextHolds =
          removed === undefined
            ? holds
            : holds.filter(
                (hold) =>
                  !(sameThread(hold.entry, target) && hold.entry.commandId === removed.commandId),
              );
        return {
          entries: nextEntries,
          holds: nextHolds,
          entriesChanged: removed !== undefined,
          holdsChanged: nextHolds.length !== holds.length,
          value: {
            entries: nextEntries,
            removed,
            supersededHoldTokens,
            supersededCommandIds,
          },
        };
      }),
    isCommandHeld: Effect.fn("ThreadTriageOutboxStore.isCommandHeld")(function* ({
      environmentId,
      threadId,
      commandId,
    }) {
      const target = { environmentId, threadId };
      const holds = yield* readAllHolds();
      for (const hold of holds) {
        if (
          sameThread(hold.entry, target) &&
          hold.entry.commandId === commandId &&
          (yield* holdLock.isHeld(hold))
        ) {
          return true;
        }
      }
      return false;
    }),
    acquireHoldLock: (token) => holdLock.acquire(token),
    suspend: ({ environmentId, threadId, actionTypes, token, suspendedAt }) =>
      runStateChange<{
        readonly entries: PendingThreadTriages;
        readonly removed: PendingThreadTriage | undefined;
        readonly supersededHoldTokens: ReadonlyArray<string>;
        readonly supersededCommandIds: ReadonlyArray<CommandId>;
      }>(({ entries, holds }) => {
        const target = { environmentId, threadId };
        const matchingHolds = holds.filter(
          (hold) => sameThread(hold.entry, target) && actionTypes.includes(hold.entry.action.type),
        );
        const matchingHoldTokens = matchingHolds.map((hold) => hold.token);
        const matchingCommandIds = [...new Set(matchingHolds.map((hold) => hold.entry.commandId))];
        const matches = (entry: PendingThreadTriage) =>
          sameThread(entry, target) && actionTypes.includes(entry.action.type);
        const removed = entries.find(matches);
        if (removed === undefined) {
          const existingHold = matchingHolds[matchingHolds.length - 1];
          if (existingHold === undefined) {
            return {
              entries,
              holds,
              entriesChanged: false,
              holdsChanged: false,
              value: {
                entries,
                removed: undefined,
                supersededHoldTokens: [],
                supersededCommandIds: [],
              },
            };
          }
          // Co-own the suspended entry under the new token so an earlier failing promotion cannot
          // restore it to the queue while this promotion is still in flight.
          const nextHolds = [...holds, { token, entry: existingHold.entry, suspendedAt }];
          return {
            entries,
            holds: nextHolds,
            entriesChanged: false,
            holdsChanged: true,
            holdsFirst: true,
            value: {
              entries,
              removed: existingHold.entry,
              supersededHoldTokens: [...matchingHoldTokens, token],
              supersededCommandIds: matchingCommandIds,
            },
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
            supersededHoldTokens: [...matchingHoldTokens, token],
            supersededCommandIds: [...new Set([...matchingCommandIds, removed.commandId])],
          },
        };
      }),
    restore: Effect.fn("ThreadTriageOutboxStore.restore")(function* ({ token }) {
      const initial = yield* runStateChange<{
        readonly entries: PendingThreadTriages;
        readonly restored: boolean;
        readonly hold?: SuspendedThreadTriage;
        readonly remainingSiblings?: ReadonlyArray<SuspendedThreadTriage>;
      }>(({ entries, holds }) => {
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
        const remainingSiblings = nextHolds.filter((candidate) => sameHeldCommand(candidate, hold));
        if (remainingSiblings.length > 0) {
          return {
            entries,
            holds: nextHolds,
            entriesChanged: false,
            holdsChanged: true,
            value: { entries, restored: false, hold, remainingSiblings },
          };
        }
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
      });
      if (
        initial.hold === undefined ||
        initial.remainingSiblings === undefined ||
        initial.remainingSiblings.length === 0
      ) {
        return { entries: initial.entries, restored: initial.restored };
      }
      for (const sibling of initial.remainingSiblings) {
        if (yield* holdLock.isHeld(sibling)) {
          return { entries: initial.entries, restored: false };
        }
      }
      const deadTokens = new Set(initial.remainingSiblings.map((sibling) => sibling.token));
      const held = initial.hold;
      return yield* runStateChange<{
        readonly entries: PendingThreadTriages;
        readonly restored: boolean;
      }>(({ entries, holds }) => {
        const presentDead = holds.filter((candidate) => deadTokens.has(candidate.token));
        if (presentDead.length === 0) {
          return {
            entries,
            holds,
            entriesChanged: false,
            holdsChanged: false,
            value: { entries, restored: false },
          };
        }
        const nextHolds = holds.filter((candidate) => !deadTokens.has(candidate.token));
        const hasLiveSibling = nextHolds.some((candidate) => sameHeldCommand(candidate, held));
        const hasEntry = entries.some((current) => sameThread(current, held.entry));
        if (!hasEntry && !hasLiveSibling) {
          const nextEntries = [...entries, held.entry];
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
      });
    }),
    listAbandonedHolds: Effect.fn("ThreadTriageOutboxStore.listAbandonedHolds")(
      function* (environmentId) {
        const candidates = (yield* readAllHolds()).filter(
          (hold) => hold.entry.environmentId === environmentId,
        );
        if (candidates.length === 0) return [];
        const heldCommandIds = new Set<CommandId>();
        for (const hold of candidates) {
          if (heldCommandIds.has(hold.entry.commandId)) continue;
          if (yield* holdLock.isHeld(hold)) {
            heldCommandIds.add(hold.entry.commandId);
          }
        }
        return candidates.filter((hold) => !heldCommandIds.has(hold.entry.commandId));
      },
    ),
    nextHoldRecheckDelayMs: Effect.fn("ThreadTriageOutboxStore.nextHoldRecheckDelayMs")(
      function* (environmentId) {
        const candidates = (yield* readAllHolds()).filter(
          (hold) => hold.entry.environmentId === environmentId,
        );
        if (candidates.length === 0) return undefined;
        const groups = new Map<CommandId, Array<SuspendedThreadTriage>>();
        for (const hold of candidates) {
          const list = groups.get(hold.entry.commandId);
          if (list === undefined) groups.set(hold.entry.commandId, [hold]);
          else list.push(hold);
        }
        let earliestMs: number | undefined;
        for (const group of groups.values()) {
          let anyHeld = false;
          let groupDelayMs: number | undefined;
          let blockedByUntimedLock = false;
          for (const hold of group) {
            if (!(yield* holdLock.isHeld(hold))) continue;
            const delayMs =
              holdLock.nextRecheckDelayMs === undefined
                ? undefined
                : yield* holdLock.nextRecheckDelayMs(hold);
            if (delayMs === undefined) {
              if (holdLock.nextRecheckDelayMs !== undefined && !(yield* holdLock.isHeld(hold))) {
                continue;
              }
              anyHeld = true;
              blockedByUntimedLock = true;
              break;
            }
            anyHeld = true;
            groupDelayMs = groupDelayMs === undefined ? delayMs : Math.max(groupDelayMs, delayMs);
          }
          if (!anyHeld) {
            return 0;
          }
          if (!blockedByUntimedLock && groupDelayMs !== undefined) {
            earliestMs =
              earliestMs === undefined ? groupDelayMs : Math.min(earliestMs, groupDelayMs);
          }
        }
        return earliestMs;
      },
    ),
    isAbandonedHold: Effect.fn("ThreadTriageOutboxStore.isAbandonedHold")(function* (token) {
      const holds = yield* readAllHolds();
      const hold = holds.find((candidate) => candidate.token === token);
      if (hold === undefined) return false;
      for (const sibling of holds) {
        if (sameHeldCommand(sibling, hold) && (yield* holdLock.isHeld(sibling))) {
          return false;
        }
      }
      return true;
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
    settleDecision: ({ environmentId, threadId, commandId, commandIds, holdTokens }) =>
      runStateChange(({ entries, holds }) => {
        const target = { environmentId, threadId };
        const tokens =
          holdTokens !== undefined && holdTokens.length > 0 ? new Set(holdTokens) : null;
        const resolvedCommandIds = new Set<CommandId>();
        if (commandId !== undefined) resolvedCommandIds.add(commandId);
        if (commandIds !== undefined) {
          for (const id of commandIds) resolvedCommandIds.add(id);
        }
        if (tokens !== null) {
          for (const hold of holds) {
            if (sameThread(hold.entry, target) && tokens.has(hold.token)) {
              resolvedCommandIds.add(hold.entry.commandId);
            }
          }
        }
        const hasCommand =
          resolvedCommandIds.size > 0 &&
          entries.some((entry) => resolvedCommandIds.has(entry.commandId));
        const nextEntries = hasCommand
          ? entries.filter((entry) => !resolvedCommandIds.has(entry.commandId))
          : entries;
        const nextHolds =
          tokens === null && resolvedCommandIds.size === 0
            ? holds
            : holds.filter(
                (hold) =>
                  !(
                    sameThread(hold.entry, target) &&
                    ((tokens !== null && tokens.has(hold.token)) ||
                      resolvedCommandIds.has(hold.entry.commandId))
                  ),
              );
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

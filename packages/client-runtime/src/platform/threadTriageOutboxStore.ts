import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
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

const OutboxHold = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  token: Schema.String,
});
type OutboxHold = typeof OutboxHold.Type;

const Stored = Schema.fromJsonString(
  Schema.Struct({
    entries: Schema.Array(PendingThreadTriage),
    holds: Schema.optional(Schema.Array(OutboxHold)),
  }),
);
const decodeStored = Schema.decodeUnknownExit(Stored);
const encodeStored = Schema.encodeSync(Stored);

const sameThread = (
  left: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  right: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
) => left.environmentId === right.environmentId && left.threadId === right.threadId;

const readState = (raw: string | null) => {
  const decoded = raw === null ? undefined : decodeStored(raw);
  if (decoded === undefined || !Exit.isSuccess(decoded)) {
    return { entries: [] as PendingThreadTriages, holds: [] as ReadonlyArray<OutboxHold> };
  }
  return {
    entries: decoded.value.entries,
    holds: decoded.value.holds ?? [],
  };
};

const writeState = (entries: PendingThreadTriages, holds: ReadonlyArray<OutboxHold>) =>
  encodeStored(holds.length === 0 ? { entries } : { entries, holds });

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
  /** Removes matching entries while holding `token` so a failed send only restores if undisturbed. */
  readonly suspend: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly actionTypes: ReadonlyArray<PendingThreadTriage["action"]["type"]>;
    readonly token: string;
  }) => Effect.Effect<
    { readonly entries: PendingThreadTriages; readonly removed: PendingThreadTriage | undefined },
    ThreadTriageOutboxStorageError
  >;
  /** Releases `token` and restores `entry` only while `token` is still held and the slot is empty. */
  readonly restore: (input: {
    readonly entry: PendingThreadTriage;
    readonly token: string;
  }) => Effect.Effect<
    { readonly entries: PendingThreadTriages; readonly restored: boolean },
    ThreadTriageOutboxStorageError
  >;
  /** Clears any restore holds for the thread and forgets `commandId` if it is still stored. */
  readonly settleDecision: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly commandId?: CommandId | undefined;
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
): ThreadTriageOutboxStoreShape {
  // Platforms whose `modify` reads and writes in separate steps rely on this to not interleave.
  const lock = Semaphore.makeUnsafe(1);
  const update: ThreadTriageOutboxStoreShape["update"] = (change) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        let result: PendingThreadTriages = [];
        return modify((raw) => {
          const { entries, holds } = readState(raw);
          result = change(entries);
          if (result === entries) return null;
          const nextHolds = holds.filter(
            (hold) =>
              entries.find((entry) => sameThread(entry, hold))?.commandId ===
              result.find((entry) => sameThread(entry, hold))?.commandId,
          );
          return writeState(result, nextHolds);
        }).pipe(Effect.map(() => result));
      }),
    );
  return {
    update,
    clearEnvironment: (environmentId) =>
      lock.withPermits(1)(
        modify((raw) => {
          const { entries, holds } = readState(raw);
          const nextEntries = entries.filter((entry) => entry.environmentId !== environmentId);
          const nextHolds = holds.filter((hold) => hold.environmentId !== environmentId);
          if (nextEntries.length === entries.length && nextHolds.length === holds.length) {
            return null;
          }
          return writeState(nextEntries, nextHolds);
        }),
      ),
    suspend: ({ environmentId, threadId, actionTypes, token }) =>
      lock.withPermits(1)(
        Effect.suspend(() => {
          let result: PendingThreadTriages = [];
          let removed: PendingThreadTriage | undefined;
          return modify((raw) => {
            const { entries, holds } = readState(raw);
            const matches = (entry: PendingThreadTriage) =>
              entry.environmentId === environmentId &&
              entry.threadId === threadId &&
              actionTypes.includes(entry.action.type);
            removed = entries.find(matches);
            if (removed === undefined) {
              result = entries;
              return null;
            }
            result = entries.filter((entry) => !matches(entry));
            return writeState(result, [...holds, { environmentId, threadId, token }]);
          }).pipe(Effect.map(() => ({ entries: result, removed })));
        }),
      ),
    restore: ({ entry, token }) =>
      lock.withPermits(1)(
        Effect.suspend(() => {
          let result: PendingThreadTriages = [];
          let restored = false;
          return modify((raw) => {
            const { entries, holds } = readState(raw);
            const held = holds.some((hold) => hold.token === token);
            const nextHolds = held ? holds.filter((hold) => hold.token !== token) : holds;
            const hasEntry = entries.some((current) => sameThread(current, entry));
            if (held && !hasEntry) {
              restored = true;
              result = [...entries, entry];
              return writeState(result, nextHolds);
            }
            result = entries;
            return held ? writeState(result, nextHolds) : null;
          }).pipe(Effect.map(() => ({ entries: result, restored })));
        }),
      ),
    settleDecision: ({ environmentId, threadId, commandId }) =>
      lock.withPermits(1)(
        Effect.suspend(() => {
          let result: PendingThreadTriages = [];
          return modify((raw) => {
            const { entries, holds } = readState(raw);
            const hasCommand =
              commandId !== undefined && entries.some((entry) => entry.commandId === commandId);
            result = hasCommand
              ? entries.filter((entry) => entry.commandId !== commandId)
              : entries;
            const nextHolds = holds.filter(
              (hold) => hold.environmentId !== environmentId || hold.threadId !== threadId,
            );
            if (!hasCommand && nextHolds.length === holds.length) {
              return null;
            }
            return writeState(result, nextHolds);
          }).pipe(Effect.map(() => result));
        }),
      ),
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

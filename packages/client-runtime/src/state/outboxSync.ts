import type { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { OutboxStoreShape } from "../platform/outboxStore.ts";
import type { EnvironmentShells } from "./environmentShells.ts";

interface OutboxEntry {
  readonly environmentId: EnvironmentId;
  readonly commandId: CommandId;
  readonly attempted?: boolean;
}

/** A device outbox's entries, held in memory as storage last gave them. */
export const makeOutboxEntries = Effect.fn("OutboxEntries.make")(function* <
  Entry extends OutboxEntry,
  E,
>(
  store: OutboxStoreShape<Entry, E>,
  /** Whether readers see two entries with one command id as the same. */
  sameEntry: (a: Entry, b: Entry) => boolean,
) {
  type Entries = ReadonlyArray<Entry>;
  const entries = yield* SubscriptionRef.make<Entries>([]);
  const sameEntries = (a: Entries, b: Entries) =>
    a.length === b.length &&
    a.every(
      (entry, index) => entry.commandId === b[index]!.commandId && sameEntry(entry, b[index]!),
    );
  /** `stored` with the entries `current` already holds: storage decodes new objects on every read. */
  const reuseEntries = (current: Entries, stored: Entries) => {
    const held = new Map(current.map((entry) => [entry.commandId, entry]));
    return stored.map((entry) => {
      const same = held.get(entry.commandId);
      return same !== undefined && same.attempted === entry.attempted ? same : entry;
    });
  };
  // Storage is shared with other tabs, so memory takes each result in the order storage gave it.
  const order = yield* Semaphore.make(1);
  const update = (change: (stored: Entries) => Entries) =>
    store.update(change).pipe(
      Effect.tap((stored) =>
        SubscriptionRef.update(entries, (current) =>
          sameEntries(current, stored) ? current : reuseEntries(current, stored),
        ),
      ),
      order.withPermit,
    );
  const read = update((stored) => stored);

  /** Never fails: an entry that stays stored is judged again on the next synchronized shell. */
  const forget = (commandId: CommandId) =>
    update((stored) =>
      stored.some((entry) => entry.commandId === commandId)
        ? stored.filter((entry) => entry.commandId !== commandId)
        : stored,
    ).pipe(Effect.ignore);

  /** Stores that the entry may have reached the server; false when it is no longer stored. */
  const markAttempted = (commandId: CommandId) =>
    update((stored) =>
      stored.some((entry) => entry.commandId === commandId && entry.attempted !== true)
        ? stored.map((entry) =>
            entry.commandId === commandId ? { ...entry, attempted: true } : entry,
          )
        : stored,
    ).pipe(Effect.map((stored) => stored.some((entry) => entry.commandId === commandId)));

  return { entries, sameEntries, changes: store.changes, update, read, forget, markAttempted };
});

/** Replays an outbox's entries whenever their environment's shell is live. */
export const makeOutboxReplay = Effect.fn("OutboxReplay.make")(function* <
  Entry extends OutboxEntry,
  E,
  ReplayError,
>(input: {
  readonly shells: EnvironmentShells["Service"];
  readonly outbox: Effect.Success<ReturnType<typeof makeOutboxEntries<Entry, E>>>;
  /** Sends the environment's entries; interrupted when its shell is no longer live. */
  readonly replay: (
    environmentId: EnvironmentId,
    /** The environment's entries now. One stored later starts another replay. */
    pending: Effect.Effect<ReadonlyArray<Entry>, E>,
  ) => Effect.Effect<void, ReplayError>;
}) {
  const { entries, sameEntries, changes, read } = input.outbox;
  // What the current live replay read first; an entry stored after that needs a new replay.
  const replayed = new Map<EnvironmentId, ReadonlySet<CommandId>>();
  const pendingFor = (environmentId: EnvironmentId) =>
    read.pipe(
      Effect.map((stored) => {
        replayed.set(environmentId, new Set(stored.map((entry) => entry.commandId)));
        return stored.filter((entry) => entry.environmentId === environmentId);
      }),
    );
  const logFailure = <Failure>(sync: Effect.Effect<void, Failure>) =>
    Stream.fromEffect(
      sync.pipe(
        Effect.catchCause((cause) => Effect.logWarning("Queued commands could not sync", cause)),
      ),
    );
  // Bumped to restart an environment's live replay.
  const replayRestarts = new Map<EnvironmentId, SubscriptionRef.SubscriptionRef<number>>();
  /** Replays an entry stored after the shell turned live. */
  const wake = (environmentId: EnvironmentId, commandId: CommandId) => {
    const restarts = replayRestarts.get(environmentId);
    return restarts === undefined || replayed.get(environmentId)?.has(commandId) === true
      ? Effect.void
      : SubscriptionRef.update(restarts, (count) => count + 1);
  };
  // Restarted on each shell status, which stops a replay when the shell is no longer synchronized
  // and so keeps one replay per environment. Any other status only loads what is stored.
  const syncs = yield* RcMap.make({
    lookup: Effect.fnUntraced(function* (environmentId: EnvironmentId) {
      const restarts = yield* SubscriptionRef.make(0);
      replayRestarts.set(environmentId, restarts);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          replayRestarts.delete(environmentId);
          replayed.delete(environmentId);
        }),
      );
      return yield* input.shells.changes(environmentId).pipe(
        Stream.map((state) => state.status),
        Stream.changesWith((a, b) => a === b),
        Stream.switchMap((status) =>
          status === "live"
            ? SubscriptionRef.changes(restarts).pipe(
                Stream.switchMap(() =>
                  logFailure(input.replay(environmentId, pendingFor(environmentId))),
                ),
              )
            : logFailure(
                Effect.suspend(() => {
                  replayed.delete(environmentId);
                  return Effect.asVoid(read);
                }),
              ),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
    }),
  });
  // Another tab's change arrives only through storage; the next shell status would be too late.
  yield* Stream.runForEach(changes, () =>
    read.pipe(
      Effect.flatMap((stored) =>
        Effect.forEach(
          new Map(
            stored
              .filter((entry) => replayed.get(entry.environmentId)?.has(entry.commandId) === false)
              .map((entry) => [entry.environmentId, entry.commandId]),
          ),
          ([environmentId, commandId]) => wake(environmentId, commandId),
          { discard: true },
        ),
      ),
      Effect.ignore,
    ),
  ).pipe(Effect.forkScoped);

  /** The environment's entries, then each change; they are sent while its shell is live. */
  const queued = (environmentId: EnvironmentId) =>
    Stream.unwrap(
      Effect.as(
        RcMap.get(syncs, environmentId),
        SubscriptionRef.changes(entries).pipe(
          Stream.map((current) => current.filter((entry) => entry.environmentId === environmentId)),
          Stream.changesWith(sameEntries),
        ),
      ),
    );

  return { wake, queued };
});

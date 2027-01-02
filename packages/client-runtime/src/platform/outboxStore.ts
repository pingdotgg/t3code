import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

/** Replaces the stored text with `next(stored)`, or keeps it when that is null. */
export type OutboxModify<E> = (
  next: (stored: string | null) => string | null,
) => Effect.Effect<void, E>;

/**
 * Commands taken while an environment is offline, kept apart from the environment cache so
 * clearing the cache does not drop them. Removing the environment does.
 */
export interface OutboxStoreShape<Entry, E> {
  /** Stores `change(stored)` in one step and returns it. Returning `stored` itself only reads. */
  readonly update: (
    change: (stored: ReadonlyArray<Entry>) => ReadonlyArray<Entry>,
  ) => Effect.Effect<ReadonlyArray<Entry>, E>;
  readonly clearEnvironment: (environmentId: EnvironmentId) => Effect.Effect<void, E>;
  /** Emits when another writer, such as another tab, changed what is stored. */
  readonly changes: Stream.Stream<void>;
}

/** Text that no longer decodes reads as empty. */
export function makeOutboxStore<
  Entry extends { readonly environmentId: EnvironmentId },
  Encoded,
  E,
>(
  entry: Schema.Codec<Entry, Encoded>,
  modify: OutboxModify<E>,
  changes: Stream.Stream<void>,
): OutboxStoreShape<Entry, E> {
  const Stored = Schema.fromJsonString(Schema.Struct({ entries: Schema.Array(entry) }));
  const decodeStored = Schema.decodeUnknownExit(Stored);
  const encodeStored = Schema.encodeSync(Stored);
  // Platforms whose `modify` reads and writes in separate steps rely on this to not interleave.
  const lock = Semaphore.makeUnsafe(1);
  const update: OutboxStoreShape<Entry, E>["update"] = (change) =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        let result: ReadonlyArray<Entry> = [];
        return modify((raw) => {
          const decoded = raw === null ? undefined : decodeStored(raw);
          const stored =
            decoded !== undefined && Exit.isSuccess(decoded) ? decoded.value.entries : [];
          result = change(stored);
          return result === stored ? null : encodeStored({ entries: result });
        }).pipe(Effect.map(() => result));
      }),
    );
  return {
    update,
    changes,
    clearEnvironment: (environmentId) =>
      update((stored) =>
        stored.some((item) => item.environmentId === environmentId)
          ? stored.filter((item) => item.environmentId !== environmentId)
          : stored,
      ).pipe(Effect.asVoid),
  };
}

/** For a client without storage of its own, such as a test. */
export const memoryOutbox = (): OutboxModify<never> => {
  let value: string | null = null;
  return (next) =>
    Effect.sync(() => {
      value = next(value) ?? value;
    });
};

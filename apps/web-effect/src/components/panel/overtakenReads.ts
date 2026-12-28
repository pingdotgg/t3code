import * as Effect from "effect/Effect";

/**
 * apps/web's revisionedQuery for a read the workspace overtakes: an agent can change the workspace
 * faster than a read ends, and a restart for each change would never let one end. A change during
 * a read restarts it once; later changes while that read runs read once more after it ends.
 */
export const followOvertakenReads = <K>(read: {
  readonly id: (key: K) => string;
  readonly reading: (key: K) => Effect.Effect<boolean>;
  /** Waits until the restarted read ends. */
  readonly ended: (key: K) => Effect.Effect<void>;
  readonly restart: (key: K) => Effect.Effect<void>;
}) =>
  Effect.map(Effect.scope, (scope) => {
    // Reads running after a restart, and whether a change since owes them another.
    const overtaken = new Map<string, "restarted" | "owed">();
    const follow = Effect.fn("OvertakenReads.follow")(function* (key: K, id: string) {
      try {
        for (;;) {
          yield* read.ended(key);
          if (overtaken.get(id) !== "owed") return;
          overtaken.set(id, "restarted");
          yield* read.restart(key);
        }
      } finally {
        overtaken.delete(id);
      }
    });
    return Effect.fn("OvertakenReads.refresh")(function* (key: K) {
      const id = read.id(key);
      if (overtaken.has(id)) {
        overtaken.set(id, "owed");
        return;
      }
      const reading = yield* read.reading(key);
      yield* read.restart(key);
      if (!reading) return;
      overtaken.set(id, "restarted");
      yield* Effect.forkIn(follow(key, id), scope);
    });
  });

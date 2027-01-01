import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * Native cache stores run their calls concurrently, so a clear's delete can overtake an older
 * write and a read can return what a clear has since deleted. A clear waits for the writes
 * already started and holds back the ones that arrive while it deletes; nothing else waits.
 */
export function makeCacheClearOrder() {
  let allGeneration = 0;
  const generations = new Map<string, number>();
  const inFlight = new Map<string, Set<Promise<void>>>();
  /** The environment each running clear covers; `null` covers all of them. */
  const clearing = new Set<{ readonly environmentId: string | null }>();
  const held = new Map<
    string,
    { readonly environmentId: string; readonly generation: number; readonly run: () => unknown }
  >();

  const generation = (environmentId: string) =>
    allGeneration + (generations.get(environmentId) ?? 0);
  const isClearing = (environmentId: string) => {
    for (const clear of clearing) {
      if (clear.environmentId === null || clear.environmentId === environmentId) return true;
    }
    return false;
  };

  const start = (environmentId: string, run: () => unknown): Promise<void> => {
    const result = Promise.resolve().then(run);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    const writes = inFlight.get(environmentId) ?? new Set();
    inFlight.set(environmentId, writes);
    writes.add(settled);
    void settled.then(() => {
      writes.delete(settled);
      if (writes.size === 0 && inFlight.get(environmentId) === writes) {
        inFlight.delete(environmentId);
      }
    });
    return result.then(() => undefined);
  };

  const releaseHeld = () => {
    for (const [key, write] of held) {
      if (isClearing(write.environmentId)) continue;
      held.delete(key);
      if (write.generation === generation(write.environmentId)) {
        void start(write.environmentId, write.run).catch(() => undefined);
      }
    }
  };

  const drain = (environmentId: string | null): Effect.Effect<void> =>
    Effect.suspend(() => {
      const writes =
        environmentId === null
          ? [...inFlight.values()].flatMap((set) => [...set])
          : [...(inFlight.get(environmentId) ?? [])];
      return writes.length === 0
        ? Effect.void
        : Effect.forEach(writes, (write) => Effect.promise(() => write), { discard: true }).pipe(
            Effect.andThen(drain(environmentId)),
          );
    });

  return {
    /** Changes when a clear covering the environment starts. */
    generation,
    /**
     * Starts `run` unless a clear has covered the environment since `writeGeneration` was read.
     * Call it synchronously where the native write would start. During a clear the write is held
     * until the clear is done and the promise resolves at once; a later write of the same `slot`
     * replaces a held one.
     */
    write: (
      environmentId: string,
      slot: string,
      writeGeneration: number,
      run: () => unknown,
    ): Promise<void> => {
      if (writeGeneration !== generation(environmentId)) return Promise.resolve();
      if (isClearing(environmentId)) {
        held.set(`${environmentId}\u0000${slot}`, {
          environmentId,
          generation: writeGeneration,
          run,
        });
        return Promise.resolve();
      }
      return start(environmentId, run);
    },
    /** None while a clear covering the environment runs, or when one started during the read. */
    read: <A, E, R>(
      environmentId: string,
      load: Effect.Effect<Option.Option<A>, E, R>,
    ): Effect.Effect<Option.Option<A>, E, R> =>
      Effect.suspend(() => {
        if (isClearing(environmentId)) return Effect.succeedNone;
        const readGeneration = generation(environmentId);
        return Effect.map(load, (value) =>
          readGeneration === generation(environmentId) ? value : Option.none(),
        );
      }),
    /** Runs `remove` for one environment, or for all of them when `environmentId` is null. */
    clear: <A, E, R>(
      environmentId: string | null,
      remove: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        if (environmentId === null) allGeneration += 1;
        else generations.set(environmentId, (generations.get(environmentId) ?? 0) + 1);
        const clear = { environmentId };
        clearing.add(clear);
        return drain(environmentId).pipe(
          Effect.andThen(remove),
          Effect.ensuring(
            Effect.sync(() => {
              clearing.delete(clear);
              releaseHeld();
            }),
          ),
        );
      }),
  };
}

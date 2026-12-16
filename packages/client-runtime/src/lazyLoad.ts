import * as Effect from "effect/Effect";

/**
 * Starts `load` on first run and shares its result: later runs succeed without an async hop, and
 * a failed load is retried by the next run. For schemas too costly to build at startup.
 */
export const lazyLoad = <A>(load: () => Promise<A>): Effect.Effect<A> => {
  let loaded: { readonly value: A } | undefined;
  let pending: Promise<A> | undefined;
  const start = () =>
    (pending ??= load().then(
      (value) => {
        loaded = { value };
        return value;
      },
      (error: unknown) => {
        pending = undefined;
        throw error;
      },
    ));
  return Effect.suspend(() => (loaded ? Effect.succeed(loaded.value) : Effect.promise(start)));
};

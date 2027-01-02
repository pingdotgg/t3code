import * as Effect from "effect/Effect";

/**
 * Lets a conversation load when its reactions do not: a failed read answers `undefined`. Forgejo
 * takes one request per comment, so after a failure that is not about one missing comment the rest
 * are skipped. Otherwise a timeout would be waited out once per comment. A rate limit still fails
 * the load, so the caller can report it and pause the host.
 */
export const makeForgejoReactionReads = () => {
  let stopped = false;
  return <A, E extends { readonly reason: string }, R>(read: Effect.Effect<A, E, R>) =>
    Effect.suspend((): Effect.Effect<A | undefined, E, R> =>
      stopped
        ? Effect.undefined
        : read.pipe(
            Effect.catch((error) => {
              if (error.reason === "rate-limited") return Effect.fail(error);
              if (error.reason !== "not-found") stopped = true;
              return Effect.logWarning("Forgejo reactions read failed", {
                reason: error.reason,
              }).pipe(Effect.as(undefined));
            }),
          ),
    );
};

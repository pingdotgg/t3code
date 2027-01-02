import * as Effect from "effect/Effect";

/**
 * Lets a conversation load when its reactions do not: a failed read answers `undefined`. Forgejo
 * takes one request per comment, so after a failure that is not about one missing comment the rest
 * are skipped. Otherwise a rate limit would be hit, or a timeout waited out, once per comment.
 */
export const makeForgejoReactionReads = () => {
  let stopped = false;
  return <A, E extends { readonly reason: string }, R>(read: Effect.Effect<A, E, R>) =>
    Effect.suspend((): Effect.Effect<A | undefined, never, R> =>
      stopped
        ? Effect.undefined
        : read.pipe(
            Effect.catch((error) => {
              if (error.reason !== "not-found") stopped = true;
              return Effect.logWarning("Forgejo reactions read failed", {
                reason: error.reason,
              }).pipe(Effect.as(undefined));
            }),
          ),
    );
};

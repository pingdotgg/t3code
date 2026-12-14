import type { GitManagerServiceError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

export const retryOnIndexLock = <A, E extends GitManagerServiceError, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.retry({
      times: 4,
      schedule: Schedule.exponential("150 millis"),
      while: (error) => error._tag === "GitCommandError" && error.reason === "index_locked",
    }),
  );

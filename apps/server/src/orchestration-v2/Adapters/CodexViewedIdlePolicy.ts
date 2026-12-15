import * as Effect from "effect/Effect";

export const codexViewedIdlePolicy = (invalidated: Effect.Effect<void> = Effect.never) => ({
  timeoutMs: 8 * 60 * 1000,
  invalidated,
});

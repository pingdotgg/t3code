// oxlint-disable effecttsgo/global-timers-in-effect -- Host turns, not Effect.sleep, are the point.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

// Effect's own yield resumes through `setImmediate` where the host defines it, which can be a
// microtask shim. Nothing from the host runs before the fiber resumes then.
const yieldToHostTimer = Effect.callback<void>((resume) => {
  setTimeout(() => resume(Effect.void), 0);
});

/**
 * Gives the host a turn, for its input, timers and renders. A client provides its own where a
 * timer is clamped, throttled or runs ahead of renders that wait.
 */
export class HostYield extends Context.Reference<Effect.Effect<void>>(
  "@t3tools/client-runtime/platform/hostYield/HostYield",
  { defaultValue: () => yieldToHostTimer },
) {}

/**
 * Yields as the running client does. Extend it with `Effect.updateService`: a `HostYield` built
 * from this would call itself.
 */
export const yieldToHost: Effect.Effect<void> = Effect.flatten(HostYield);

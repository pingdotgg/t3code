import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/**
 * Permits shared by every provider instance in the process, one per running
 * status check. Boot, interval, and manual refreshes queue here in arrival
 * order, so a host with many instances runs a few probes at a time instead of
 * all of them at once.
 */
export const ProviderCheckPermits = Context.Reference<Semaphore.Semaphore>(
  "@t3tools/provider-core/server/ProviderCheckPermits",
  { defaultValue: () => Semaphore.makeUnsafe(Math.max(4, NodeOS.availableParallelism())) },
);

/**
 * Run one status check once it holds a permit. Provider timeouts live inside
 * the check, so time spent waiting in line never counts against them.
 */
export const withProviderCheckPermit = Effect.fn("ProviderCheckPermits.withProviderCheckPermit")(
  function* <A, E, R>(check: Effect.Effect<A, E, R>): Effect.fn.Return<A, E, R> {
    const permits = yield* ProviderCheckPermits;
    return yield* permits.withPermits(1)(check);
  },
);

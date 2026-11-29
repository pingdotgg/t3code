import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import * as ProviderAdapter from "./ProviderAdapter.ts";

type Adapter = ProviderAdapter.ProviderAdapterV2["Service"];

export const makeLazyOrchestrationAdapter = Effect.fn("makeLazyOrchestrationAdapter")(function* <
  E,
  R,
>(input: {
  readonly adapter: Omit<Adapter, "openSession">;
  readonly load: Effect.Effect<Adapter, E, R>;
}) {
  const instanceScope = yield* Scope.Scope;
  const context = yield* Effect.context<R>();
  const initialize = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (instanceScope.state._tag === "Closed") {
        return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
          driver: input.adapter.driver,
        });
      }
      const attemptScope = yield* Scope.fork(instanceScope);
      return yield* restore(
        input.load.pipe(
          Effect.provideService(Scope.Scope, attemptScope),
          Effect.provideContext(context),
        ),
      ).pipe(
        Effect.filterOrFail(
          () => instanceScope.state._tag !== "Closed",
          () =>
            new ProviderAdapter.ProviderAdapterSessionStoppedError({
              driver: input.adapter.driver,
            }),
        ),
        Effect.onExit((exit) =>
          Exit.isFailure(exit) ? Scope.close(attemptScope, exit) : Effect.void,
        ),
      );
    }),
  );
  const getAdapter = yield* Effect.cachedWithTTL(initialize, (exit) =>
    Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
  );
  return ProviderAdapter.ProviderAdapterV2.of({
    ...input.adapter,
    openSession: Effect.fn("LazyOrchestrationAdapter.openSession")(function* (sessionInput) {
      const adapter = yield* Effect.suspend(() =>
        instanceScope.state._tag === "Closed"
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterSessionStoppedError({
                driver: input.adapter.driver,
              }),
            )
          : getAdapter.pipe(
              // A cancelled session must not interrupt the instance's shared initialization.
              Effect.forkIn(instanceScope),
              Effect.flatMap(Fiber.join),
            ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: input.adapter.driver,
              providerSessionId: sessionInput.providerSessionId,
              cause,
            }),
          ),
        ),
      );
      return yield* adapter.openSession(sessionInput);
    }),
  });
});

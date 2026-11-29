import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

/** Initialization belongs to the server, independently of the first caller's lifetime. */
export const make = Effect.fn("LazyResource.make")(function* <A, E, R>(
  initialize: Effect.Effect<A, E, R | Scope.Scope>,
) {
  let initialized: Option.Option<A> = Option.none();
  const context = yield* Effect.context<R>();
  const serverScope = yield* Effect.scope;
  const cached = yield* Effect.cachedWithTTL(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(serverScope, "sequential");
        return yield* restore(
          initialize.pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.tap((value) =>
              Effect.sync(() => {
                initialized = Option.some(value);
              }),
            ),
          ),
        ).pipe(
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
        );
      }),
    ).pipe(Effect.setContext(context)),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  );
  const pending = cached.pipe(Effect.forkIn(serverScope), Effect.flatMap(Fiber.join));
  return {
    get: Effect.suspend(() =>
      serverScope.state._tag === "Closed"
        ? Effect.interrupt
        : Option.isSome(initialized)
          ? Effect.succeed(initialized.value)
          : pending,
    ),
    current: Effect.sync(() => (serverScope.state._tag === "Closed" ? Option.none() : initialized)),
  };
});

export const makeLayer = Effect.fn("LazyResource.makeLayer")(function* <I, S, E, R>(
  tag: Context.Service<I, S>,
  load: Effect.Effect<Layer.Layer<I, E, R>>,
) {
  const memoMap = yield* Layer.CurrentMemoMap;
  return yield* make(
    Effect.gen(function* () {
      const layer = yield* load;
      const scope = yield* Effect.scope;
      const context = yield* Layer.buildWithMemoMap(layer, memoMap, scope).pipe(Effect.orDie);
      return Context.get(context, tag);
    }),
  );
});

/** Capture the actual build memo map, including the map owned by Layer.fresh. */
export const layer = <I, S, E, R>(tag: Context.Service<I, S>, make: Effect.Effect<S, E, R>) =>
  Layer.fromBuildMemo((memoMap, scope) =>
    make.pipe(
      Effect.provideService(Layer.CurrentMemoMap, memoMap),
      Effect.provideService(Scope.Scope, scope),
      Effect.map((service) => Context.make(tag, service)),
    ),
  );

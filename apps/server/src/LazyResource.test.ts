import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as LazyResource from "./LazyResource.ts";

it.effect("shares initialization when the first caller is interrupted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let acquisitions = 0;
      let releases = 0;
      const { get, current } = yield* LazyResource.make(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              acquisitions++;
            }),
            () =>
              Effect.sync(() => {
                releases++;
              }),
          );
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(finish);
          return { value: 42 };
        }),
      );
      assert.isTrue(Option.isNone(yield* current));
      const first = yield* Effect.forkChild(get);
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(get);
      yield* Fiber.interrupt(first);
      yield* Deferred.succeed(finish, undefined);
      const value = yield* Fiber.join(second);
      assert.strictEqual(value, yield* get);
      assert.strictEqual(acquisitions, 1);
      assert.strictEqual(releases, 0);
      assert.strictEqual(Option.getOrThrow(yield* current), value);
    }),
  ),
);

it.effect("closes partial initialization and retries after failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let attempts = 0;
      let releases = 0;
      const scope = yield* Scope.make();
      const { get } = yield* LazyResource.make(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              attempts++;
            }),
            () =>
              Effect.sync(() => {
                releases++;
              }),
          );
          if (attempts === 1) return yield* Effect.fail("first-attempt");
          return 42;
        }),
      ).pipe(Effect.provideService(Scope.Scope, scope));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(get)));
      assert.strictEqual(releases, 1);
      assert.strictEqual(yield* get, 42);
      assert.strictEqual(attempts, 2);
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(releases, 2);
      assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(get)));
    }),
  ),
);

it.effect("interrupts unfinished initialization and releases its resources at shutdown", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let released = false;
      const scope = yield* Scope.make();
      const { get } = yield* LazyResource.make(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.void, () =>
            Effect.sync(() => {
              released = true;
            }),
          );
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }),
      ).pipe(Effect.provideService(Scope.Scope, scope));
      const caller = yield* Effect.forkChild(get);
      yield* Deferred.await(started);
      yield* Scope.close(scope, Exit.void);
      assert.isTrue(released);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(caller)));
    }),
  ),
);

it.effect("reuses dependencies from the server's layer memo map", () =>
  Effect.scoped(
    Effect.gen(function* () {
      class Shared extends Context.Service<Shared, { readonly value: object }>()(
        "t3/LazyResource.test/Shared",
      ) {}
      class Loaded extends Context.Service<Loaded, { readonly value: object }>()(
        "t3/LazyResource.test/Loaded",
      ) {}
      let acquisitions = 0;
      const shared = Layer.sync(Shared, () => {
        acquisitions++;
        return { value: {} };
      });
      const loaded = Layer.effect(
        Loaded,
        Effect.map(Shared, (service) => ({ value: service.value })),
      ).pipe(Layer.provide(shared));
      const shell = LazyResource.layer(
        Loaded,
        Effect.gen(function* () {
          const { get } = yield* LazyResource.makeLayer(Loaded, Effect.succeed(loaded));
          return yield* get;
        }),
      );
      const context = yield* Layer.build(Layer.fresh(Layer.merge(shared, shell)));
      assert.strictEqual(Context.get(context, Shared).value, Context.get(context, Loaded).value);
      assert.strictEqual(acquisitions, 1);
    }),
  ),
);

it.effect("closes failed layer acquisitions before a new attempt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      class Resource extends Context.Service<Resource, number>()("t3/LazyResource.test/Resource") {}
      let attempts = 0;
      let releases = 0;
      const dependency = Layer.effect(
        Resource,
        Effect.acquireRelease(
          Effect.sync(() => ++attempts),
          () =>
            Effect.sync(() => {
              releases++;
            }),
        ),
      );
      const loaded = Layer.effect(
        Resource,
        Resource.pipe(
          Effect.filterOrFail(
            (attempt) => attempt !== 1,
            () => "retry",
          ),
        ),
      ).pipe(Layer.provide(dependency));
      const shell = LazyResource.layer(
        Resource,
        Effect.gen(function* () {
          const { get } = yield* LazyResource.makeLayer(Resource, Effect.succeed(loaded));
          assert.isTrue(Exit.isFailure(yield* Effect.exit(get)));
          assert.strictEqual(releases, 1);
          return yield* get;
        }),
      );
      const context = yield* Layer.build(shell);
      assert.strictEqual(Context.get(context, Resource), 2);
      assert.strictEqual(attempts, 2);
    }),
  ),
);

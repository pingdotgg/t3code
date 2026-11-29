import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as LazyHttpRoutes from "./LazyHttpRoutes.ts";

const request = HttpServerRequest.fromWeb(new Request("http://localhost/cold/item"));
const routes = HttpRouter.add("GET", "/cold/item", HttpServerResponse.text("ready"));

it.effect("defers route construction and shares it after a requesting client is canceled", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      let acquisitions = 0;
      let releases = 0;
      const scope = yield* Scope.make();
      const app = yield* HttpRouter.toHttpEffect(
        LazyHttpRoutes.layer(
          ["/cold/*"],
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
            yield* Deferred.await(ready);
            return routes;
          }),
        ),
      ).pipe(Effect.provideService(Scope.Scope, scope));
      assert.equal(acquisitions, 0);
      const call = app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.scoped,
      );
      const first = yield* Effect.forkChild(call);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(first);
      const second = yield* Effect.forkChild(call);
      yield* Deferred.succeed(ready, undefined);
      assert.equal((yield* Fiber.join(second)).status, 200);
      assert.equal((yield* call).status, 200);
      assert.equal(acquisitions, 1);
      assert.equal(releases, 0);
      yield* Scope.close(scope, Exit.void);
      assert.equal(releases, 1);
      assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(call)));
    }),
  ),
);

it.effect("disposes failed route initialization and retries on the next request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let attempts = 0;
      let releases = 0;
      const scope = yield* Scope.make();
      const app = yield* HttpRouter.toHttpEffect(
        LazyHttpRoutes.layer(
          ["/cold/*"],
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
            if (attempts === 1) return yield* Effect.die("initialization failed");
            return routes;
          }),
        ),
      ).pipe(Effect.provideService(Scope.Scope, scope));
      const call = app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.scoped,
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(call)));
      assert.equal(releases, 1);
      assert.equal((yield* call).status, 200);
      assert.equal(attempts, 2);
      yield* Scope.close(scope, Exit.void);
      assert.equal(releases, 2);
    }),
  ),
);

it.effect("cancels unfinished route construction when the server closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let released = false;
      const scope = yield* Scope.make();
      const app = yield* HttpRouter.toHttpEffect(
        LazyHttpRoutes.layer(
          ["/cold/*"],
          Effect.gen(function* () {
            yield* Effect.acquireRelease(Effect.void, () =>
              Effect.sync(() => {
                released = true;
              }),
            );
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }).pipe(Effect.as(routes)),
        ),
      ).pipe(Effect.provideService(Scope.Scope, scope));
      const caller = yield* app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.scoped,
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* Scope.close(scope, Exit.void);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(caller)));
      assert.isTrue(released);
    }),
  ),
);

it.effect("keeps the initializing request out of the cached route context", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const app = yield* HttpRouter.toHttpEffect(
        LazyHttpRoutes.layer(
          ["/cold/*"],
          Effect.gen(function* () {
            // HttpApiBuilder also retains the context in which its routes are constructed.
            const context = yield* Effect.context<never>();
            return HttpRouter.add(
              "GET",
              "/cold/item",
              Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
                HttpServerResponse.empty({ status: request.headers.authorization ? 204 : 401 }),
              ).pipe(Effect.provide(context)),
            );
          }),
        ),
      );
      const authorized = HttpServerRequest.fromWeb(
        new Request("http://localhost/cold/item", { headers: { authorization: "Bearer first" } }),
      );
      assert.equal(
        (yield* app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, authorized)))
          .status,
        204,
      );
      assert.equal(
        (yield* app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)))
          .status,
        401,
      );
    }),
  ),
);

import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { vi } from "vite-plus/test";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as Ws from "./ws.ts";

type Handler = () => Effect.Effect<HttpServerResponse.HttpServerResponse>;
const runtime = vi.hoisted(() => ({
  initialize: undefined as (() => Effect.Effect<Handler, never, Scope.Scope>) | undefined,
}));
vi.mock("./wsRpcRuntime.ts", async () => {
  const Effect = await import("effect/Effect");
  return { makeHandler: Effect.suspend(() => runtime.initialize!()) };
});

const makeApp = (authorized = true) =>
  Effect.gen(function* () {
    const auth = yield* Layer.build(
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateWebSocketUpgrade: () =>
          authorized
            ? Effect.succeed({
                sessionId: AuthSessionId.make("lazy-test"),
                subject: "one-time-token",
                method: "bearer-access-token",
                scopes: [],
              })
            : Effect.fail(
                new EnvironmentAuth.ServerAuthInvalidCredentialError({
                  diagnostic: "Rejected by the fixture.",
                }),
              ),
      }),
    );
    const app = yield* HttpRouter.toHttpEffect(
      // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off -- The mocked runtime needs only Scope.
      Ws.layer as Layer.Layer<
        never,
        never,
        HttpRouter.HttpRouter | EnvironmentAuth.EnvironmentAuth
      >,
    ).pipe(Effect.provide(auth));
    return app.pipe(Effect.provide(auth));
  });

const request = HttpServerRequest.fromWeb(
  new Request(
    `http://localhost/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
  ),
);

it.effect(
  "shares initialization after the first connecting client is canceled and closes it with the server",
  () => {
    let attempts = 0;
    let released = 0;
    return Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      runtime.initialize = () =>
        Effect.gen(function* () {
          attempts++;
          yield* Effect.acquireRelease(Effect.void, () =>
            Effect.sync(() => {
              released++;
            }),
          );
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(ready);
          return () => Effect.succeed(HttpServerResponse.empty());
        });
      yield* Effect.gen(function* () {
        const app = yield* makeApp();
        const connect = app.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          Effect.scoped,
        );
        const first = yield* Effect.forkChild(connect);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(first);
        const others = yield* Effect.forEach([1, 2], () => Effect.forkChild(connect));
        yield* Deferred.succeed(ready, undefined);
        const responses = yield* Effect.forEach(others, Fiber.join);
        assert.deepEqual(
          responses.map((response) => response.status),
          [204, 204],
        );
        assert.equal(attempts, 1);
        assert.equal(released, 0);
      }).pipe(Effect.scoped);
      assert.equal(released, 1);
    });
  },
);

it.effect("closes a failed initialization scope and retries the next connection", () => {
  let attempts = 0;
  let released = 0;
  return Effect.gen(function* () {
    runtime.initialize = () =>
      Effect.gen(function* () {
        attempts++;
        yield* Effect.acquireRelease(Effect.void, () =>
          Effect.sync(() => {
            released++;
          }),
        );
        if (attempts === 1) return yield* Effect.die("initialization failed");
        return () => Effect.succeed(HttpServerResponse.empty());
      });
    yield* Effect.gen(function* () {
      const app = yield* makeApp();
      const connect = app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.scoped,
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(connect)));
      assert.equal(released, 1);
      assert.equal((yield* connect).status, 204);
      assert.equal(attempts, 2);
    }).pipe(Effect.scoped);
    assert.equal(released, 2);
  });
});

it.effect("rejects incompatible and unauthenticated requests before initializing RPCs", () =>
  Effect.gen(function* () {
    let attempts = 0;
    runtime.initialize = () =>
      Effect.sync(() => {
        attempts++;
        return () => Effect.succeed(HttpServerResponse.empty());
      });
    const app = yield* makeApp(false);
    const incompatible = yield* app.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("http://localhost/ws")),
      ),
    );
    assert.equal(incompatible.status, 426);
    const unauthorized = yield* app.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    );
    assert.equal(unauthorized.status, 401);
    assert.equal(attempts, 0);
  }).pipe(Effect.scoped),
);

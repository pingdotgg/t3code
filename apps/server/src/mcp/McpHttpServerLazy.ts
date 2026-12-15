import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { HttpRouter } from "effect/http";

import { MCP_HTTP_PATH } from "../httpCors.ts";

const MCP_HTTP_METHODS = ["POST", "DELETE", "GET", "PUT", "PATCH", "OPTIONS"] as const;

const loadMcpHandler = () =>
  Effect.promise(() => import("./McpHttpServer.ts")).pipe(
    Effect.flatMap(({ layer: mcpLayer }) => HttpRouter.toHttpEffect(mcpLayer)),
  );

type McpHttpHandler = Effect.Success<ReturnType<typeof loadMcpHandler>>;
type McpHttpError = Effect.Error<ReturnType<typeof loadMcpHandler>>;
type McpHttpServices = Exclude<
  Effect.Services<ReturnType<typeof loadMcpHandler>>,
  Scope.Scope | HttpRouter.HttpRouter
>;

// Defer importing and registering MCP toolkits and JSON schemas until the first /mcp request.
export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const serverScope = yield* Scope.Scope;
    const services = Context.omit(HttpRouter.HttpRouter)(
      yield* Effect.context<McpHttpServices | HttpRouter.HttpRouter>(),
    );
    let pending: Deferred.Deferred<McpHttpHandler, McpHttpError> | undefined;

    // Check, publish and fork with no yield point and no interruption, so concurrent first
    // requests share one load and a published Deferred always has a fiber completing it.
    const startLoad = Effect.suspend(() => {
      if (pending !== undefined) return Effect.succeed(pending);
      const deferred = Deferred.makeUnsafe<McpHttpHandler, McpHttpError>();
      pending = deferred;
      return Deferred.complete(
        deferred,
        loadMcpHandler().pipe(
          Effect.provideContext(services),
          Scope.provide(serverScope),
          Effect.tapCause(() =>
            Effect.sync(() => {
              if (pending === deferred) pending = undefined;
            }),
          ),
        ),
      ).pipe(Effect.interruptible, Effect.forkIn(serverScope), Effect.as(deferred));
    }).pipe(Effect.uninterruptible);

    const routeHandler = startLoad.pipe(
      Effect.flatMap(Deferred.await),
      Effect.withSpan("McpHttpServerLazy.getHandler"),
      Effect.flatten,
    );
    for (const method of MCP_HTTP_METHODS) {
      yield* router.add(method, MCP_HTTP_PATH, routeHandler);
    }
  }),
);

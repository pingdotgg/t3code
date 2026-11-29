import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { HttpRouter } from "effect/http";

import { MCP_HTTP_PATH } from "../httpCors.ts";
import type * as Runtime from "./McpHttpServerRuntime.ts";

export { McpClientAuthenticator } from "./McpClientAuthenticator.ts";

export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save preview screenshot to ${this.screenshotPath}.`;
  }
}

const loadRuntime = Effect.promise(() => import("./McpHttpServerRuntime.ts"));

const lazyLayer = <A, E, R>(getLayer: (runtime: typeof Runtime) => Layer.Layer<A, E, R>) =>
  Layer.unwrap(Effect.map(loadRuntime, getLayer));

export const layerHtmlToolkit = lazyLayer((runtime) => runtime.layerHtmlToolkit);
export const layerPreviewToolkit = lazyLayer((runtime) => runtime.layerPreviewToolkit);
export const layerOrchestratorToolkit = lazyLayer((runtime) => runtime.layerOrchestratorToolkit);
export const layerThreadToolkit = lazyLayer((runtime) => runtime.layerThreadToolkit);
export const layerMessageToolkit = lazyLayer((runtime) => runtime.layerMessageToolkit);
export const layerProjectRegistration = lazyLayer((runtime) => runtime.layerProjectRegistration);
export const layerAttachmentToolkit = lazyLayer((runtime) => runtime.layerAttachmentToolkit);
export const layerPullRequestsToolkit = lazyLayer((runtime) => runtime.layerPullRequestsToolkit);
export const layerDeviceToolkit = lazyLayer((runtime) => runtime.layerDeviceToolkit);
export const layerInProcessMcpServer = lazyLayer((runtime) => runtime.layerInProcessMcpServer);
export const layerTools = lazyLayer((runtime) => runtime.layerTools);
export const layerToolSearch = lazyLayer((runtime) => runtime.layerToolSearch);
export const layerMilestoneEvents = lazyLayer((runtime) => runtime.layerMilestoneEvents);

export const toolkitRegistration: typeof Runtime.toolkitRegistration = (toolkit, handlers) =>
  lazyLayer((runtime) => runtime.toolkitRegistration(toolkit, handlers));

export const layerMcpTransport: typeof Runtime.layerMcpTransport = (registrations) =>
  lazyLayer((runtime) => runtime.layerMcpTransport(registrations));

const makeHandler = Effect.flatMap(loadRuntime, (runtime) =>
  // The server memo map already owns a router, so this handler needs a fresh one.
  HttpRouter.toHttpEffect(runtime.layer.pipe(Layer.provideMerge(Layer.fresh(HttpRouter.layer)))),
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const context = yield* Effect.context<Effect.Services<typeof makeHandler>>();
    const serverScope = yield* Effect.scope;
    const initialize = Effect.fn("McpHttpServer.initialize")(() =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(serverScope, "sequential");
          return yield* restore(makeHandler.pipe(Effect.provideService(Scope.Scope, scope))).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void,
            ),
          );
        }),
      ),
    );
    const getHandler = yield* Effect.cachedWithTTL(
      initialize().pipe(Effect.provide(context)),
      (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    );
    const router = yield* HttpRouter.HttpRouter;
    yield* router.add(
      "*",
      MCP_HTTP_PATH,
      Effect.gen(function* () {
        // Request cancellation must not abandon initialization or close the shared transport.
        const handler = yield* getHandler.pipe(
          Effect.forkIn(serverScope),
          Effect.flatMap(Fiber.join),
        );
        return yield* handler;
      }),
    );
  }),
);

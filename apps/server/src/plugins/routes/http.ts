import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  PLUGIN_API_ROUTE_PREFIX,
  PluginConfigWriteRequest,
  PluginRenderFailure,
  pluginConfigEndpointPath,
  pluginHostActionPath,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Mime from "effect/http/Mime";

import * as ServerConfig from "../../config.ts";
import { authenticateRawRouteWithScope } from "../../http.ts";
import * as PluginHost from "../host/PluginHost.ts";
import { removeInstalledPlugin } from "../installer/remove.ts";

class PluginHandlerError extends Schema.TaggedError<
  PluginHandlerError,
  { readonly brand: unique symbol }
>()("PluginHandlerError", { cause: Schema.Defect() }) {}

const notFound = HttpServerResponse.empty({ status: 404 });
const contentHeaders = {
  "cache-control": "no-store",
  "content-security-policy": "sandbox",
  "x-content-type-options": "nosniff",
};

const conflict = (detail: string) =>
  HttpServerResponse.jsonUnsafe({ detail }, { status: 409, headers: contentHeaders });

const listPlugins = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  const host = yield* PluginHost.PluginHost;
  return HttpServerResponse.jsonUnsafe(yield* host.list, { headers: contentHeaders });
});

const dispatchPlugin = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId, "*": subPath = "" } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const matched = yield* host.findRoute(pluginId, subPath);
  if (matched === undefined) return notFound;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const webRequest = yield* HttpServerRequest.toWeb(request);
  return yield* Effect.tryPromise({
    try: async () => {
      const headers = new Headers(webRequest.headers);
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("dpop");
      const response = await matched.handler(new Request(webRequest, { headers }), matched.match);
      return HttpServerResponse.setHeaders(HttpServerResponse.fromWeb(response), contentHeaders);
    },
    catch: (cause) => new PluginHandlerError({ cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Refresh plugin HTTP handler failed", { pluginId, cause }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 500 })),
      ),
    ),
  );
});

const serveClientFile = Effect.gen(function* () {
  const { method } = yield* HttpServerRequest.HttpServerRequest;
  if (method !== "GET" && method !== "HEAD") return notFound;
  yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  const { pluginId, "*": assetPath } = yield* HttpRouter.params;
  if (pluginId === undefined || assetPath === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const file = yield* host.resolveClientFile(pluginId, assetPath);
  if (file === undefined) return notFound;
  const contentType = Option.getOrElse(Mime.getType(file), () => "application/octet-stream");
  return yield* HttpServerResponse.file(file, { contentType, headers: contentHeaders }).pipe(
    Effect.orElseSucceed(() => notFound),
  );
});

const manageConfig = Effect.fn("PluginHost.manageConfig")(function* (write: boolean) {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const body = write
    ? yield* HttpServerRequest.schemaBodyJson(PluginConfigWriteRequest).pipe(Effect.option)
    : Option.none();
  if (write && Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });
  const values = yield* host
    .config(pluginId, Option.getOrUndefined(body)?.values)
    .pipe(Effect.catchTags({ InvalidPluginConfig: () => Effect.succeed(null) }));
  if (values === null) return HttpServerResponse.empty({ status: 400 });
  if (values === undefined) return notFound;
  return HttpServerResponse.jsonUnsafe({ pluginId, values }, { headers: contentHeaders });
});

const setEnabled = Effect.fn("PluginHost.manageEnablement")(function* (enabled: boolean) {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  return yield* host.setEnabled(pluginId, enabled).pipe(
    Effect.as(HttpServerResponse.empty({ status: 204 })),
    Effect.catchTags({
      PluginLoadError: (error) => Effect.succeed(conflict(error.message)),
      PluginStateBusyError: (error) => Effect.succeed(conflict(error.message)),
    }),
  );
});

const reportRenderFailure = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const failure = yield* HttpServerRequest.schemaBodyJson(PluginRenderFailure).pipe(Effect.option);
  if (Option.isNone(failure)) return HttpServerResponse.empty({ status: 400 });
  const host = yield* PluginHost.PluginHost;
  return yield* host
    .reportRenderFailure(pluginId, failure.value)
    .pipe(
      Effect.as(HttpServerResponse.empty({ status: 204 })),
      Effect.catchTags({ PluginLoadError: () => Effect.succeed(notFound) }),
    );
});

const uninstall = Effect.gen(function* () {
  yield* authenticateRawRouteWithScope(AuthTerminalOperateScope);
  const { pluginId } = yield* HttpRouter.params;
  if (pluginId === undefined) return notFound;
  const host = yield* PluginHost.PluginHost;
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  return yield* removeInstalledPlugin(pluginId, {
    baseDir,
    stateDir,
    disable: (id) => host.setEnabled(id, false),
  }).pipe(
    Effect.andThen(host.refresh),
    Effect.as(HttpServerResponse.empty({ status: 204 })),
    Effect.catchTags({
      InvalidPluginIdError: () => Effect.succeed(notFound),
      PluginNotInstalledError: () => Effect.succeed(notFound),
      PluginStateBusyError: (error) => Effect.succeed(conflict(error.message)),
    }),
  );
});

export const layer = Layer.mergeAll(
  HttpRouter.add("GET", PLUGIN_API_ROUTE_PREFIX, listPlugins),
  HttpRouter.add("GET", pluginConfigEndpointPath(":pluginId"), manageConfig(false)),
  HttpRouter.add("POST", pluginConfigEndpointPath(":pluginId"), manageConfig(true)),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "enable"), setEnabled(true)),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "disable"), setEnabled(false)),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "render-failure"), reportRenderFailure),
  HttpRouter.add("POST", pluginHostActionPath(":pluginId", "uninstall"), uninstall),
  HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId/client/*`, serveClientFile),
  HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId`, dispatchPlugin),
  HttpRouter.add("*", `${PLUGIN_API_ROUTE_PREFIX}/:pluginId/*`, dispatchPlugin),
);

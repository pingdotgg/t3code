// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer requires Node's HTTP server constructor.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import { WEB_INSTALLED_PREFIX, type ProviderInstallation } from "@t3tools/plugin-api/installation";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";

import { ProviderPluginError } from "./ProviderPluginError.ts";

export const serveInstalledNode = Effect.fn("InstalledNodeArtifacts.serve")(function* ({
  nodeFiles,
  selection,
}: ProviderInstallation) {
  const random = yield* SecureRandom.SecureRandom;
  const prefix = `/${Hex.encode(yield* random.randomBytes(16))}`;
  const server = yield* NodeHttpServer.make(
    () => NodeHttp.createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }),
    { host: "127.0.0.1", port: 0 },
  ).pipe(Effect.mapError((cause) => new ProviderPluginError({ stage: "load", cause })));
  if (server.address._tag === "UnixPathAddress") {
    return yield* new ProviderPluginError({
      stage: "load",
      cause: "Expected a loopback TCP address.",
    });
  }
  const host = `127.0.0.1:${server.address.port}`;
  yield* server
    .serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (
          (request.method !== "GET" && request.method !== "HEAD") ||
          request.headers.host !== host ||
          !request.url.startsWith(`${prefix}/`)
        ) {
          return HttpServerResponse.empty({ status: 404 });
        }
        const path = request.url.slice(prefix.length);
        const bytes = nodeFiles.get(path);
        if (!bytes) return HttpServerResponse.empty({ status: 404 });
        return HttpServerResponse.uint8Array(bytes, {
          contentType: Option.getOrElse(Mime.getType(path), () => "application/octet-stream"),
          headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        });
      }),
    )
    .pipe(Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => true));
  const plugins = selection.plugins.map((plugin) => {
    const { release } = plugin;
    const { node, web } = release.artifacts;
    if (!plugin.enabled || !web.entry.startsWith(WEB_INSTALLED_PREFIX)) return plugin;
    const artifactPrefix = web.entry.slice(0, WEB_INSTALLED_PREFIX.length + 64);
    const entry = `http://${host}${prefix}${artifactPrefix}/${node.entry}`;
    return { ...plugin, release: { ...release, artifacts: { web, node: { ...node, entry } } } };
  });
  return { ...selection, plugins };
});

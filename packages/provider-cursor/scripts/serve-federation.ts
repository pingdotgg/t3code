#!/usr/bin/env node

// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer requires Node's HTTP server constructor.
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

class GrokNodeArtifactsMissing extends Schema.TaggedError<GrokNodeArtifactsMissing>()(
  "GrokNodeArtifactsMissing",
  { directory: Schema.String },
) {
  override get message(): string {
    return "Build the Grok Node federation artifact before serving it.";
  }
}

const contentType = (extension: string) => {
  switch (extension) {
    case ".js":
    case ".mjs":
    case ".cjs":
      return "text/javascript; charset=utf-8";
    case ".json":
    case ".map":
      return "application/json; charset=utf-8";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
};

const serveFederation = Effect.fn("serveGrokFederation")(function* ({
  port,
}: {
  readonly port: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const artifactDirectory = yield* path.fromFileUrl(
    new URL("../dist/federation/node/", import.meta.url),
  );
  const manifest = yield* fs
    .stat(path.join(artifactDirectory, "mf-manifest.json"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (manifest?.type !== "File") {
    return yield* new GrokNodeArtifactsMissing({ directory: artifactDirectory });
  }
  const root = yield* fs.realPath(artifactDirectory);
  const isWithinRoot = (file: string) => {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const route = HttpRouter.add(
    "*",
    "*",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.method !== "GET" && request.method !== "HEAD") {
        return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
      }
      const decoded = Option.liftThrowable(decodeURIComponent)(request.url.split("?", 1)[0] ?? "/");
      if (
        Option.isNone(decoded) ||
        !decoded.value.startsWith("/") ||
        decoded.value.includes("\0")
      ) {
        return HttpServerResponse.empty({ status: 400 });
      }
      const requested = path.resolve(root, `.${decoded.value}`);
      if (!isWithinRoot(requested)) return HttpServerResponse.empty({ status: 404 });
      const real = yield* fs.realPath(requested).pipe(Effect.option);
      if (Option.isNone(real) || !isWithinRoot(real.value)) {
        return HttpServerResponse.empty({ status: 404 });
      }
      const info = yield* fs.stat(real.value).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File") {
        return HttpServerResponse.empty({ status: 404 });
      }
      const mime = contentType(path.extname(real.value));
      const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
      return request.method === "HEAD"
        ? HttpServerResponse.empty({
            headers: {
              ...headers,
              "content-type": mime,
              "content-length": String(info.value.size),
            },
          })
        : yield* HttpServerResponse.file(real.value, { contentType: mime, headers });
    }),
  );
  yield* Layer.build(
    HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port })),
    ),
  );
  yield* Console.log(`Grok Node artifact: http://127.0.0.1:${port}/mf-manifest.json`);
  return yield* Effect.never;
}, Effect.scoped);

const command = Command.make(
  "serve-grok-federation",
  {
    port: Argument.Int("port").pipe(
      Argument.withSchema(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
      ),
      Argument.withDefault(3101),
    ),
  },
  serveFederation,
).pipe(
  Command.withDescription("Serve the built Grok Node artifact on loopback until interrupted."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

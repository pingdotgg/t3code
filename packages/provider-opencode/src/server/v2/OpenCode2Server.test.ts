import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe } from "vite-plus/test";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "../OpenCodeServerLedger.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";

// Shapes and content types observed on `opencode serve` 2.0.18 (pid and port replaced). 1.x
// answers /api/info with its web UI: 200 text/html.
const UNAUTHORIZED_BODY = '{"_tag":"UnauthorizedError","message":"Authentication required"}';
const SPA_BODY = "<!doctype html><html><head><title>OpenCode</title></head></html>";

const layerServerReplying = (reply: {
  readonly status: number;
  readonly contentType?: string;
  readonly body: string;
}) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(reply.body, {
            status: reply.status,
            headers: reply.contentType === undefined ? {} : { "content-type": reply.contentType },
          }),
        ),
      ),
    ),
  );

describe("OpenCode2Server error details", () => {
  const serverUrl = "http://user:url-secret@127.0.0.1:1/?token=query-secret";
  const detailFor = (httpClient: Layer.Layer<HttpClient.HttpClient>) =>
    Effect.gen(function* () {
      const server = yield* OpenCode2Server.make({
        binaryPath: "opencode",
        serverUrl,
        serverPassword: "secret",
        directory: "/project",
        environment: {},
      });
      const error = yield* server.withConnection(() => Effect.void).pipe(Effect.flip);
      return error.detail;
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          OpenCode2Client.layer.pipe(Layer.provide(httpClient)),
          OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    );

  it.effect("never include the server URL", () =>
    Effect.gen(function* () {
      const layerHanging = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.never),
      );
      const timedOut = yield* detailFor(layerHanging).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const details = [
        yield* detailFor(FetchHttpClient.layer),
        yield* detailFor(layerServerReplying({ status: 401, body: "" })),
        yield* detailFor(layerServerReplying({ status: 502, contentType: "text/plain", body: "" })),
        yield* detailFor(
          layerServerReplying({ status: 200, contentType: "text/html", body: SPA_BODY }),
        ),
        yield* Fiber.join(timedOut),
      ];
      assert.deepStrictEqual(details, [
        "Could not reach the OpenCode server.",
        "The OpenCode server rejected the server password.",
        "The OpenCode server returned HTTP 502.",
        "The server is not an OpenCode 2 server.",
        "Timed out waiting for the OpenCode server.",
      ]);
      for (const detail of details) {
        assert.notInclude(detail, "url-secret");
        assert.notInclude(detail, "query-secret");
        assert.notInclude(detail, "127.0.0.1");
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

const FAKE_SERVER = `import { createServer } from "node:http";
const expected = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_PASSWORD).toString("base64");
const server = createServer((request, response) => {
  if (request.headers.authorization !== expected) {
    response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Basic" });
    response.end(${JSON.stringify(UNAUTHORIZED_BODY)});
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ version: "2.0.18", pid: process.pid, urls: [], paths: { tmp: "/tmp" } }));
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write("server listening on http://127.0.0.1:" + server.address().port + "\\n");
  process.stdout.write("server password not-the-t3-password\\n");
});
`;

// Observed on OpenCode 2.6.7 while another process holds the shared database lock: directories named
// "locked" fail. A first location load that fails breaks every later one in that process.
const LOCKING_SERVER = `import { createServer } from "node:http";
let state = "new";
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const reply = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (url.pathname === "/api/info") {
    return reply(200, { version: "2.6.7", pid: process.pid, urls: [], paths: { tmp: "/tmp" } });
  }
  const directory = url.searchParams.get("location[directory]");
  const locked = directory === "/locked";
  if (state === "new") state = locked ? "broken" : "loaded";
  if (locked || state === "broken") {
    return reply(500, { _tag: "UnknownError", message: "Storage is in use by another process", ref: "err_1" });
  }
  reply(200, { location: { directory }, data: [] });
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write("server listening on http://127.0.0.1:" + server.address().port + "\\n");
});
`;

const writeFakeOpenCode = Effect.fnUntraced(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode2-fake-" });
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const binaryPath = path.join(directory, isWindows ? "opencode.cmd" : "opencode");
  const scriptPath = path.join(directory, "opencode.mjs");
  yield* fs.writeFileString(scriptPath, script);
  yield* fs.writeFileString(
    binaryPath,
    isWindows
      ? `@echo off\r\n"${yield* HostProcess.ExecutablePath}" "${scriptPath}" %*\r\n`
      : `#!/bin/sh\nexec "${yield* HostProcess.ExecutablePath}" "${scriptPath}" "$@"\n`,
  );
  if (!isWindows) yield* fs.chmod(binaryPath, 0o755);
  return { directory, binaryPath };
});

const layerSpawned = Layer.mergeAll(
  OpenCode2Client.layer,
  OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

describe("OpenCode2Server spawned server", () => {
  it.live("is ready once /api/info accepts the generated password", () =>
    Effect.gen(function* () {
      const { directory, binaryPath } = yield* writeFakeOpenCode(FAKE_SERVER);

      const server = yield* OpenCode2Server.make({
        binaryPath,
        serverUrl: "",
        serverPassword: "",
        directory,
        environment: { ...(yield* HostProcess.Environment), OPENCODE_SERVER_PASSWORD: "ambient" },
      });
      const first = yield* server.withConnection((connection) => Effect.succeed(connection));
      const second = yield* server.withConnection((connection) => Effect.succeed(connection));
      assert.strictEqual(first.version, "2.0.18");
      assert.strictEqual(first.external, false);
      assert.strictEqual(second.client, first.client);
      if (first.processExit === undefined)
        return yield* Effect.die("Missing owned process lifetime");
      return first.processExit;
    }).pipe(Effect.scoped, Effect.flatten, Effect.provide(layerSpawned)),
  );

  it.live("replaces a server only when its first location load lost the database lock", () =>
    Effect.gen(function* () {
      const { directory, binaryPath } = yield* writeFakeOpenCode(LOCKING_SERVER);
      const server = yield* OpenCode2Server.make({
        binaryPath,
        serverUrl: "",
        serverPassword: "",
        directory,
        environment: yield* HostProcess.Environment,
      });
      const list = (connection: OpenCode2Server.OpenCode2Connection, at: string) =>
        connection.client.provider.list({ location: { directory: at } }).pipe(Effect.exit);
      // An open session keeps its borrow, so it must see the exit to move to the next server.
      const lost = yield* server.withConnection((connection) =>
        list(connection, "/locked").pipe(
          Effect.andThen(connection.processExit ?? Effect.die("Missing owned process lifetime")),
          Effect.as(connection.url),
        ),
      );
      yield* server.withConnection((connection) =>
        Effect.gen(function* () {
          assert.notStrictEqual(connection.url, lost);
          assert.strictEqual((yield* list(connection, "/project"))._tag, "Success");
          assert.strictEqual((yield* list(connection, "/locked"))._tag, "Failure");
          assert.strictEqual((yield* list(connection, "/project"))._tag, "Success");
          assert.isTrue(yield* server.isRunning);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerSpawned)),
  );
});

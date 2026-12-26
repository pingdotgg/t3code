import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Shell from "@opencode/schema/shell";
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

// OpenCode 2.6.7 whose first launch lost the shared database lock: it keeps answering server info
// and fails everything else. Later launches are healthy and no longer have the earlier shell.
const LOCKED_ONCE_SERVER = `import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
const launches = new URL("./launches", import.meta.url);
appendFileSync(launches, process.pid + "\\n");
const locked = readFileSync(launches, "utf8").trim().split("\\n").length === 1;
const server = createServer((request, response) => {
  const reply = (status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const { pathname } = new URL(request.url, "http://127.0.0.1");
  if (pathname === "/api/info") {
    return reply(200, { version: "2.6.7", pid: process.pid, urls: [], paths: { tmp: "/tmp" } });
  }
  if (locked) {
    return reply(500, { _tag: "UnknownError", message: "Storage is in use by another process", ref: "err_1" });
  }
  if (pathname.startsWith("/api/shell/")) {
    return reply(404, { _tag: "ShellNotFoundError", id: "sh_pending", message: "Shell command not found" });
  }
  reply(200, { location: { directory: process.cwd() }, data: [] });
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
  return { directory, binaryPath, launches: path.join(directory, "launches") };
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

  it.live("replaces a server whose startup lost the database lock before lending it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { directory, binaryPath, launches } = yield* writeFakeOpenCode(LOCKED_ONCE_SERVER);
      const server = yield* OpenCode2Server.make({
        binaryPath,
        serverUrl: "",
        serverPassword: "",
        directory,
        environment: yield* HostProcess.Environment,
      });
      // The locked server answers this with a 500; only a healthy one can say the shell is gone.
      const pendingShell = yield* server.withConnection(({ client }) =>
        client.shell
          .output({ id: Shell.ID.make("sh_pending"), location: { directory } })
          .pipe(Effect.flip),
      );
      assert.strictEqual(pendingShell._tag, "ShellNotFoundError");
      const pids = (yield* fs.readFileString(launches)).trim().split("\n").map(Number);
      assert.lengthOf(pids, 2);
      assert.throws(() => process.kill(pids[0]!, 0), /ESRCH/);
    }).pipe(Effect.scoped, Effect.provide(layerSpawned)),
  );
});

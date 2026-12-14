import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  ContextAgentApp,
  ContextAgentAppUnavailableError,
  type ContextAgentLaunch,
  layer,
} from "./engineApp.ts";

/**
 * Stands in for the context-agent executable: it serves `/api/version` on a free port, records the
 * port in the storage folder's lock as the app does, and removes the lock when it is stopped. Each
 * start appends what it was started with to `FAKE_APP_STARTS`.
 */
const FAKE_APP = `
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const args = process.argv.slice(2);
appendFileSync(
  process.env.FAKE_APP_STARTS,
  JSON.stringify({ pid: process.pid, args, cwd: process.cwd() }) + "\\n",
);
if (process.env.FAKE_APP_MODE === "fail") {
  console.error("port 5173 is in use");
  process.exit(1);
}
const lock = join(args[args.indexOf("--storage") + 1], "backend.lock");
const server = createServer((request, response) => {
  const found = request.url === "/api/version";
  response.writeHead(found ? 200 : 404, { "content-type": "application/json" });
  response.end(found ? JSON.stringify({ release: "test" }) : "{}");
});
server.listen(0, "127.0.0.1", () => {
  writeFileSync(
    lock,
    JSON.stringify({ pid: process.pid, instanceId: "fake", port: server.address().port }),
  );
});
const stop = () => {
  rmSync(lock, { force: true });
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;

const Start = Schema.Struct({
  pid: Schema.Int,
  args: Schema.Array(Schema.String),
  cwd: Schema.String,
});
const decodeStart = Schema.decodeUnknownEffect(Schema.fromJsonString(Start));

const platform = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);

/** One server's app service; closing the scope is the server stopping. */
const startServer = Effect.fnUntraced(function* (scope: Scope.Scope) {
  const services = yield* Layer.buildWithScope(Layer.provide(layer, platform), scope);
  return Context.get(services, ContextAgentApp);
});

const fakeApp = Effect.fnUntraced(function* (mode: "serve" | "fail" = "serve") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const storageRoot = path.join(folder, "storage");
  const startsFile = path.join(folder, "starts");
  const script = path.join(folder, "fake-app.mjs");
  const command = path.join(folder, "context-agent");
  yield* fs.makeDirectory(storageRoot);
  yield* fs.writeFileString(script, FAKE_APP);
  yield* fs.writeFileString(command, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  yield* fs.chmod(command, 0o755);
  const launch: ContextAgentLaunch = {
    command,
    environment: { ...process.env, FAKE_APP_STARTS: startsFile, FAKE_APP_MODE: mode },
    home: folder,
    storageRoot,
    canStart: true,
  };
  const starts = fs.readFileString(startsFile).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.flatMap((text) =>
      Effect.forEach(
        text.split("\n").filter((line) => line !== ""),
        (line) => decodeStart(line),
      ),
    ),
  );
  const lockExists = fs.exists(path.join(storageRoot, "backend.lock"));
  return { launch, starts, lockExists };
});

const isUnavailable = Schema.is(ContextAgentAppUnavailableError);

describe("the context-agent app", () => {
  it.live("is started when none runs, found afterwards, and stopped with the server", () =>
    Effect.gen(function* () {
      const fake = yield* fakeApp();
      const serverScope = yield* Scope.make();
      const app = yield* startServer(serverScope);

      const url = yield* app.url(fake.launch);
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.strictEqual(yield* app.url(fake.launch), url);
      const starts = yield* fake.starts;
      assert.strictEqual(starts.length, 1);
      // A free port, no browser, the instance's storage, and the home folder, which opens no project.
      assert.deepEqual(starts[0]?.args, [
        "--port",
        "auto",
        "--no-open",
        "--storage",
        fake.launch.storageRoot,
      ]);
      assert.strictEqual(starts[0]?.cwd, fake.launch.home);
      assert.deepEqual(
        yield* Stream.runHead(app.follow(fake.launch)),
        Option.some(Option.some(url)),
      );

      yield* Scope.close(serverScope, Exit.void);
      assert.isFalse(yield* fake.lockExists);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("leaves an app it found running when the server stops", () =>
    Effect.gen(function* () {
      const fake = yield* fakeApp();
      const ownerScope = yield* Scope.make();
      const owner = yield* startServer(ownerScope);
      const url = yield* owner.url(fake.launch);

      const otherScope = yield* Scope.make();
      const other = yield* startServer(otherScope);
      assert.strictEqual(yield* other.url(fake.launch), url);
      yield* Scope.close(otherScope, Exit.void);
      assert.isTrue(yield* fake.lockExists);
      assert.strictEqual((yield* fake.starts).length, 1);

      yield* Scope.close(ownerScope, Exit.void);
      assert.isFalse(yield* fake.lockExists);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("says what the app said when it stopped before answering, and waits to try again", () =>
    Effect.gen(function* () {
      const fake = yield* fakeApp("fail");
      const app = yield* startServer(yield* Effect.scope);

      const error = yield* Effect.flip(app.url(fake.launch));
      assert.isTrue(isUnavailable(error));
      assert.include(error.message, "exit code 1");
      assert.include(error.message, "port 5173 is in use");
      assert.strictEqual(yield* Effect.flip(app.url(fake.launch)), error);
      assert.strictEqual((yield* fake.starts).length, 1);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("is never started while the provider is off", () =>
    Effect.gen(function* () {
      const fake = yield* fakeApp();
      const app = yield* startServer(yield* Effect.scope);

      const error = yield* Effect.flip(app.url({ ...fake.launch, canStart: false }));
      assert.include(error.message, "not running");
      assert.deepEqual(yield* fake.starts, []);
      assert.deepEqual(
        yield* Stream.runHead(app.follow({ ...fake.launch, canStart: false })),
        Option.some(Option.none()),
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("is found by the instance that registered it, while it stays registered", () =>
    Effect.gen(function* () {
      const fake = yield* fakeApp();
      const app = yield* startServer(yield* Effect.scope);
      const instanceId = ProviderInstanceId.make("contextAgent");

      assert.deepEqual(yield* app.launchOf(instanceId), Option.none());
      const instanceScope = yield* Scope.make();
      yield* Scope.provide(app.register(instanceId, fake.launch), instanceScope);
      assert.deepEqual(yield* app.launchOf(instanceId), Option.some(fake.launch));
      assert.deepEqual(
        yield* Stream.runHead(app.followLaunch(instanceId)),
        Option.some(Option.some(fake.launch)),
      );
      yield* Scope.close(instanceScope, Exit.void);
      assert.deepEqual(yield* app.launchOf(instanceId), Option.none());
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("waits for beforeStart before spawning and does not cache its failure", () =>
    Effect.gen(function* () {
      const fake = yield* fakeApp();
      const app = yield* startServer(yield* Effect.scope);
      const gate = yield* Deferred.make<void>();
      let allow = false;

      const gated: ContextAgentLaunch = {
        ...fake.launch,
        beforeStart: Effect.gen(function* () {
          yield* Deferred.await(gate);
          if (!allow) {
            return yield* new ContextAgentAppUnavailableError({ detail: "still downloading" });
          }
        }),
      };

      const pending = yield* app.url(gated).pipe(Effect.flip, Effect.forkChild);
      assert.deepEqual(yield* fake.starts, []);

      yield* Deferred.succeed(gate, undefined);
      const error = yield* Fiber.join(pending);
      assert.strictEqual(error.message, "still downloading");
      assert.deepEqual(yield* fake.starts, []);

      allow = true;
      const url = yield* app.url(gated);
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.strictEqual((yield* fake.starts).length, 1);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});

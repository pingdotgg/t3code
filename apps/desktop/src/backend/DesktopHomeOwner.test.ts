// oxlint-disable effecttsgo/node-builtin-import -- Spawns a real process that holds the ownership lock.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { takeHostServicePairing } from "../ipc/methods/localEnvironment.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const withTempHome = <A, E>(
  run: (
    userdata: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-home-owner-" });
    yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
    return yield* run(`${home}/userdata`).pipe(
      Effect.provide(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: home,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.0.0",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: home })),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("local service discovery", () => {
  it("accepts only loopback origins for the recorded service port", () => {
    const service = { pid: 1, port: 3773, serviceManaged: true, origin: "http://127.0.0.1:3773" };
    assert.equal(DesktopHomeOwner.serviceLoopbackOrigin(service), service.origin);
    const standalone = { ...service, serviceManaged: false };
    assert.equal(DesktopHomeOwner.serviceLoopbackOrigin(standalone, true), service.origin);
    assert.isNull(
      DesktopHomeOwner.serviceLoopbackOrigin(
        { ...standalone, origin: "http://host.lan:3773" },
        true,
      ),
    );
    for (const changes of [
      { serviceManaged: false },
      { port: 4773 },
      { origin: "http://127.0.0.1@other.test:3773" },
      { origin: "https://pc.example.ts.net" },
      { devUrl: "http://localhost:5173" },
    ]) {
      assert.isNull(DesktopHomeOwner.serviceLoopbackOrigin({ ...service, ...changes }));
    }
  });

  it.live("pairs a matching locked home once and never issues for another environment", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const env = yield* DesktopEnvironment.DesktopEnvironment;
        const runtime = {
          pid: process.pid,
          port: 3773,
          serviceManaged: true,
          origin: "http://127.0.0.1:3773",
          serverVersion: env.appVersion,
        };
        yield* fs.writeFileString(`${userdata}/server-runtime.json`, JSON.stringify(runtime));
        yield* fs.writeFileString(`${userdata}/environment-id`, "home");
        const entry = `${userdata}/test-cli.mjs`;
        yield* fs.writeFileString(
          entry,
          `if (process.argv.slice(2, 5).join(" ") === "auth pairing create" && process.argv.includes(process.env.T3CODE_HOME)) console.log(JSON.stringify({credential:"once"}))`,
        );
        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        try {
          lock.exec("BEGIN EXCLUSIVE;");
          let reportedId = "different";
          const attempt = DesktopHomeOwner.prepareServicePairing(true).pipe(
            Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
              ...env,
              backendEntryPath: entry,
              backendCwd: userdata,
            }),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      environmentId: reportedId,
                      label: "Local service",
                      platform: { os: "linux", arch: "x64" },
                      serverVersion: env.appVersion,
                      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                      capabilities: {},
                    }),
                  ),
                ),
              ),
            ),
            Effect.provideService(DesktopConnectionCatalogStore.DesktopConnectionCatalogStore, {
              get: Effect.succeedNone,
              set: () => Effect.succeed(false),
            }),
          );
          assert.isFalse(yield* attempt);
          assert.isNull(yield* takeHostServicePairing.handler(undefined));
          reportedId = "home";
          assert.isTrue(yield* attempt);
          assert.deepEqual(yield* takeHostServicePairing.handler(undefined), {
            environmentId: "home",
            host: runtime.origin,
            pairingCode: "once",
          });
          assert.isNull(yield* takeHostServicePairing.handler(undefined));
        } finally {
          lock.close();
        }
      }).pipe(Effect.provide(DesktopState.layer)),
    ),
  );
});

describe("DesktopHomeOwner.awaitHomeOwnershipRelease", () => {
  it.effect("waits for a shutting-down owner to release the lock, then gives up", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        lock.exec("BEGIN EXCLUSIVE;");
        const released = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("5 seconds");
        lock.close();
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Fiber.join(released));

        const held = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        held.exec("BEGIN EXCLUSIVE;");
        const owned = yield* Effect.forkChild(DesktopHomeOwner.awaitHomeOwnershipRelease());
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(owned));
        held.close();
      }),
    ),
  );
});

describe("DesktopHomeOwner.awaitLiveHomeOwner", () => {
  it.effect("finds a background service that records itself 11 seconds after taking the lock", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        yield* Effect.addFinalizer(() => Effect.sync(() => lock.close()));
        lock.exec("BEGIN EXCLUSIVE;");
        let runtimeState = "";
        const found = yield* Effect.forkChild(
          DesktopHomeOwner.awaitLiveHomeOwner().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readFileString: () => Effect.sync(() => runtimeState),
            }),
          ),
        );
        yield* TestClock.adjust("11 seconds");
        runtimeState = JSON.stringify({ pid: process.pid, port: 3773, serviceManaged: true });
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(Option.isSome(yield* Fiber.join(found)));
      }).pipe(Effect.scoped),
    ),
  );
});

// A process holding the ownership lock with the command line the SSH launch script starts.
const spawnSshLaunchedOwner = (userdata: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(`${userdata}/server-owner.sqlite`)}); db.exec("BEGIN EXCLUSIVE"); console.log("held"); setInterval(() => {}, 1000);`,
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          "3999",
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      await new Promise((resolve) => child.stdout.once("data", resolve));
      return child;
    }),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  );

describe("DesktopHomeOwner.reclaimHomeFromSshServer", () => {
  it.live("stops only a same-or-older server launched over SSH and holds the launch lock", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = userdata.slice(0, -"/userdata".length);
        const owner = yield* spawnSshLaunchedOwner(userdata);
        const writeRuntime = (serverVersion: string) =>
          fs.writeFileString(
            `${userdata}/server-runtime.json`,
            JSON.stringify({ version: 1, pid: owner.pid, port: 3999, serverVersion }),
          );
        yield* writeRuntime("0.0.0");
        assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());

        yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
        yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
        yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
        yield* writeRuntime("0.0.1");
        assert.isFalse(yield* DesktopHomeOwner.reclaimHomeFromSshServer());
        assert.isNull(owner.exitCode ?? owner.signalCode);

        yield* writeRuntime("0.0.0");
        const launchLock = `${home}/ssh-launch/.launch.lock`;
        const lockRemoved = yield* Deferred.make<void>();
        const reclaimed = yield* DesktopHomeOwner.reclaimHomeFromSshServer().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            remove: (path, options) =>
              fs
                .remove(path, options)
                .pipe(
                  Effect.tap(() =>
                    path === launchLock ? Deferred.succeed(lockRemoved, undefined) : Effect.void,
                  ),
                ),
          }),
        );
        assert.isTrue(reclaimed);
        if (owner.signalCode === null) {
          yield* Effect.promise(() => new Promise((resolve) => owner.once("exit", resolve)));
        }
        assert.strictEqual(owner.signalCode, "SIGTERM");
        assert.strictEqual(yield* fs.readFileString(launchLock), `${process.pid}\n`);

        const backend = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        backend.exec("BEGIN EXCLUSIVE;");
        yield* Deferred.await(lockRemoved);
        assert.isFalse(yield* fs.exists(launchLock));
        backend.close();
      }).pipe(Effect.scoped),
    ),
  );
});

describe("DesktopHomeOwner.awaitHomeAvailable", () => {
  it.live("reclaims a server launched over SSH that records itself while startup waits", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = userdata.slice(0, -"/userdata".length);
        const runtimePath = `${userdata}/server-runtime.json`;
        const owner = yield* spawnSshLaunchedOwner(userdata);
        yield* fs.makeDirectory(`${home}/ssh-launch/key`, { recursive: true });
        yield* fs.writeFileString(`${home}/ssh-launch/key/managed`, "managed\n");
        yield* fs.writeFileString(`${home}/ssh-launch/key/pid`, `${owner.pid}\n`);
        const runtime = JSON.stringify({
          version: 1,
          pid: owner.pid,
          port: 3999,
          serverVersion: "0.0.0",
        });

        // The server writes its runtime metadata only after the first reclaim attempt found none.
        const available = yield* DesktopHomeOwner.awaitHomeAvailable().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, encoding) =>
              fs
                .readFileString(file, encoding)
                .pipe(
                  Effect.tapError(() =>
                    file === runtimePath ? fs.writeFileString(runtimePath, runtime) : Effect.void,
                  ),
                ),
          }),
        );
        assert.isTrue(available);
        if (owner.signalCode === null) {
          yield* Effect.promise(() => new Promise((resolve) => owner.once("exit", resolve)));
        }
        assert.strictEqual(owner.signalCode, "SIGTERM");
      }).pipe(Effect.scoped),
    ),
  );
});

describe("DesktopHomeOwner.homeOwnedMessage", () => {
  it("gives a background service owner a stop command that names the T3 home", () => {
    const message = DesktopHomeOwner.homeOwnedMessage(
      Option.some({ pid: 24684, port: 3773, serviceManaged: true, serverVersion: "0.1.16" }),
      "C:\\Users\\me\\.t3",
    );
    assert.match(message, /t3 service uninstall --base-dir \S+/);
    assert.include(message, 't3 service uninstall --base-dir "C:\\Users\\me\\.t3"');
  });

  it("names a known home when no owner is recorded, and stays generic when the home is unknown", () => {
    assert.include(
      DesktopHomeOwner.unknownHomeOwnerMessage("/home/me/.t3"),
      '`--base-dir "/home/me/.t3"`',
    );
    assert.notInclude(DesktopHomeOwner.unknownHomeOwnerMessage(null), '--base-dir "');
  });
});

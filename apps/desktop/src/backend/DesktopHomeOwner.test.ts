// oxlint-disable effecttsgo/node-builtin-import -- The fixture signs a challenge on the actual TCP listener the desktop verifies, and spawns a real process that holds the ownership lock.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { lanDiscoveryProofMessage } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const withTempHome = <A, E, R>(
  run: (
    userdata: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path | R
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
          appPath: home,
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

describe("DesktopHomeOwner.authenticateHomeOwner", () => {
  it.live("attaches only to the home that signed the session and revokes it at exit", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const env = yield* DesktopEnvironment.DesktopEnvironment;
        const environmentId = "bde15824-93d9-4339-a70a-599fcbe36b27";
        const sessionId = "9f907b0c-c099-47b3-8568-eb4594cf5ef1";
        const key = Buffer.alloc(32, 1);
        const token = `YQ.${key.toString("base64url")}`;
        yield* fs.makeDirectory(env.path.dirname(env.backendEntryPath), { recursive: true });
        yield* fs.writeFileString(env.path.join(userdata, "environment-id"), environmentId);
        yield* fs.writeFileString(
          env.backendEntryPath,
          `
          import { appendFileSync } from "node:fs";
          const args = process.argv.slice(2);
          const home = args[args.indexOf("--base-dir") + 1];
          appendFileSync(home + "/commands", args.slice(0, 3).join(" ") + "\\n");
          if (args[2] === "issue") console.log(JSON.stringify(${JSON.stringify({ sessionId, token })}));
          else if (!args.includes("${sessionId}")) process.exit(1);
        `,
        );

        let correctHome = false;
        const server = NodeHttp.createServer(async (request, response) => {
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          const { nonce, payload } = JSON.parse(Buffer.concat(chunks).toString());
          const address = server.address();
          if (!address || typeof address === "string" || payload !== "YQ") {
            response.writeHead(400).end();
            return;
          }
          const proof = NodeCrypto.createHmac("sha256", correctHome ? key : Buffer.alloc(32, 2))
            .update(lanDiscoveryProofMessage(nonce, environmentId, "127.0.0.1", address.port))
            .digest("base64url");
          response.end(JSON.stringify({ proof }));
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
          ),
          () =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.close(() => resolve());
                  server.closeAllConnections();
                }),
            ),
        );
        const address = server.address();
        assert(address !== null && typeof address !== "string");
        const legacy = { pid: process.pid, port: address.port };
        assert.isTrue(Option.isNone(yield* DesktopHomeOwner.authenticateHomeOwner(legacy)));
        const owner = { ...legacy, managedPolicy: null };
        const attach = DesktopHomeOwner.authenticateHomeOwner(owner);
        assert.isTrue(
          Option.isNone(
            yield* attach.pipe(
              Effect.provide(
                DesktopManagedPolicy.layerTest({
                  schemaVersion: 1,
                  organization: "Managed",
                }),
              ),
            ),
          ),
        );
        assert.isTrue(
          Option.isNone(
            yield* DesktopHomeOwner.authenticateHomeOwner({
              ...owner,
              managedPolicy: { organization: "Managed" },
            }),
          ),
        );
        assert.isTrue(Option.isNone(yield* attach));
        correctHome = true;
        assert.deepEqual(yield* Effect.scoped(attach), Option.some({ port: address.port, token }));
        assert.deepEqual(
          (yield* fs.readFileString(env.path.join(env.baseDir, "commands"))).trim().split("\n"),
          [
            "auth session issue",
            "auth session revoke",
            "auth session issue",
            "auth session revoke",
          ],
        );
      }).pipe(Effect.provide([DesktopManagedPolicy.layerTest(), NodeCryptoServices.layer])),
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

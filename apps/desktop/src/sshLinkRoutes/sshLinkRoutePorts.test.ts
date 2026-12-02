import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";

import { candidatePort, makeSshLinkRoutePortsStore } from "./sshLinkRoutePorts.ts";

const LAUNCHER_ID = "0123456789abcdef0123456789abcdef";

const netWith = (taken: ReadonlySet<number> = new Set()) =>
  NetService.NetService.of({
    canListenOnHost: (port) => Effect.succeed(!taken.has(port)),
    probeListenOnHost: (port) => Effect.succeed(!taken.has(port)),
    isPortAvailableOnLoopback: (port) => Effect.succeed(!taken.has(port)),
    hasListenerOnHost: (port) => Effect.succeed(taken.has(port)),
    reserveLoopbackPort: () => Effect.succeed(41_773),
    findAvailablePort: (preferred) => Effect.succeed(preferred),
  });

const openStore = (
  filePath: string,
  options: { readonly launcherId?: string; readonly taken?: ReadonlySet<number> } = {},
) =>
  makeSshLinkRoutePortsStore({
    filePath,
    launcherId: Effect.succeed(options.launcherId ?? LAUNCHER_ID),
  }).pipe(Effect.provideService(NetService.NetService, netWith(options.taken)));

const warningsLogger = (warnings: unknown[]) =>
  Logger.layer(
    [
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      }),
    ],
    { mergeWithExisting: false },
  );

const failing = (method: "writeFileString" | "rename") =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return FileSystem.FileSystem.of({
      ...fileSystem,
      [method]: (path: string) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method,
            pathOrDescriptor: path,
          }),
        ),
    });
  });

const withStateDir = <A, E, R>(use: (stateDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-ssh-link-route-ports-test-",
    });
    return yield* use(stateDir);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const seededRoute = (localPort: number, remotePort: number) => ({
  localPort,
  remotePort,
  previousLocalPorts: [],
  previousRemotePorts: [],
});

describe("candidatePort", () => {
  // Published FNV-1a 32-bit vectors ("" 0x811c9dc5, "a" 0xe40c292c, "foobar" 0xbf9cf968),
  // each taken mod 40000 and offset by 20000.
  it.each([
    { seed: "", port: 36_261 },
    { seed: "a", port: 22_220 },
    { seed: "foobar", port: 35_720 },
  ])("maps FNV-1a of $seed into the route port range", ({ seed, port }) => {
    assert.equal(candidatePort(seed), port);
    assert.equal(candidatePort(seed), candidatePort(seed));
  });

  it("gives the local and remote seeds of one route different ports", () => {
    assert.notEqual(
      candidatePort(`${LAUNCHER_ID}|devbox|local`),
      candidatePort(`${LAUNCHER_ID}|devbox|remote`),
    );
  });
});

describe("makeSshLinkRoutePortsStore", () => {
  it.effect("wraps a moved port from the top of 20000-59999 back to its start", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const filePath = `${stateDir}/ssh-link-routes.json`;
        yield* fileSystem.writeFileString(
          filePath,
          JSON.stringify({ enabled: true, routes: { devbox: seededRoute(59_999, 59_999) } }),
        );
        const store = yield* openStore(filePath);
        assert.equal((yield* store.moveLocalPort("devbox")).localPort, 20_000);
        assert.equal((yield* store.moveRemotePort("devbox")).remotePort, 20_000);
      }),
    ),
  );

  it.effect("loads enabled when the file is missing", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const store = yield* openStore(`${stateDir}/ssh-link-routes.json`);
        assert.isTrue(yield* store.enabled);
      }),
    ),
  );

  it.effect.each([
    { name: "not JSON", contents: '{"enabled":true,"secret-token-1', reason: "invalid-json" },
    {
      name: "the wrong shape",
      contents: '{"enabled":"secret-token-1","routes":{}}',
      reason: "invalid-schema",
    },
  ])(
    "loads disabled and warns without the contents when the file is $name",
    ({ contents, reason }) =>
      withStateDir((stateDir) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const filePath = `${stateDir}/ssh-link-routes.json`;
          yield* fileSystem.writeFileString(filePath, contents);
          const warnings: unknown[] = [];
          const store = yield* openStore(filePath).pipe(Effect.provide(warningsLogger(warnings)));
          assert.isFalse(yield* store.enabled);
          assert.deepEqual(warnings, [["ssh.linkRoute.store.unreadable", { filePath, reason }]]);
        }),
      ),
  );

  it.effect("keeps a route's ports across reloads instead of recomputing them", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const filePath = `${stateDir}/ssh-link-routes.json`;
        const first = yield* (yield* openStore(filePath)).ports("devbox");
        const reloaded = yield* openStore(filePath, {
          launcherId: "fedcba9876543210fedcba9876543210",
        });
        assert.deepEqual(yield* reloaded.ports("devbox"), first);
      }),
    ),
  );

  it.effect("allocates the same in-range ports for the same launcher and route", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const one = yield* (yield* openStore(`${stateDir}/one.json`)).ports("devbox");
        const two = yield* (yield* openStore(`${stateDir}/two.json`)).ports("devbox");
        const otherLauncher = yield* (yield* openStore(`${stateDir}/three.json`, {
          launcherId: "fedcba9876543210fedcba9876543210",
        })).ports("devbox");
        assert.deepEqual(two, one);
        assert.notDeepEqual(otherLauncher, one);
        for (const port of [one.localPort, one.remotePort]) {
          assert.isAtLeast(port, 20_000);
          assert.isBelow(port, 60_000);
        }
      }),
    ),
  );

  it.effect("skips local candidates something already listens on, up to 20 times", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const free = yield* (yield* openStore(`${stateDir}/free.json`)).ports("devbox");
        assert.isBelow(free.localPort, 60_000 - 21, "the candidate must not wrap in this test");
        const oneTaken = yield* (yield* openStore(`${stateDir}/one.json`, {
          taken: new Set([free.localPort]),
        })).ports("devbox");
        assert.equal(oneTaken.localPort, free.localPort + 1);

        const twentyTaken = yield* (yield* openStore(`${stateDir}/twenty.json`, {
          taken: new Set(Array.from({ length: 20 }, (_, index) => free.localPort + index)),
        })).ports("devbox");
        assert.equal(twentyTaken.localPort, free.localPort + 20);
      }),
    ),
  );

  it.effect("moves each port to the next candidate, remembers the old one, and persists it", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const filePath = `${stateDir}/ssh-link-routes.json`;
        yield* fileSystem.writeFileString(
          filePath,
          JSON.stringify({ enabled: true, routes: { devbox: seededRoute(45_001, 46_001) } }),
        );
        const store = yield* openStore(filePath);
        yield* store.moveLocalPort("devbox");
        yield* store.moveRemotePort("devbox");
        const reloaded = yield* openStore(filePath);
        assert.deepEqual(yield* reloaded.ports("devbox"), {
          localPort: 45_002,
          remotePort: 46_002,
          previousLocalPorts: [45_001],
          previousRemotePorts: [46_001],
        });
      }),
    ),
  );

  it.effect("keeps only the last 50 previous ports", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const filePath = `${stateDir}/ssh-link-routes.json`;
        const previous = Array.from({ length: 50 }, (_, index) => 30_000 + index);
        yield* fileSystem.writeFileString(
          filePath,
          JSON.stringify({
            enabled: true,
            routes: {
              devbox: { ...seededRoute(45_001, 46_001), previousLocalPorts: previous },
            },
          }),
        );
        const moved = yield* (yield* openStore(filePath)).moveLocalPort("devbox");
        assert.deepEqual(moved.previousLocalPorts, [...previous.slice(1), 45_001]);
      }),
    ),
  );

  it.effect("keeps both of two concurrent port moves across a reload", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const filePath = `${stateDir}/ssh-link-routes.json`;
        yield* fileSystem.writeFileString(
          filePath,
          JSON.stringify({
            enabled: true,
            routes: { alpha: seededRoute(45_001, 46_001), beta: seededRoute(47_001, 48_001) },
          }),
        );
        const store = yield* openStore(filePath);
        yield* Effect.all([store.moveLocalPort("alpha"), store.moveRemotePort("beta")], {
          concurrency: "unbounded",
        });
        const reloaded = yield* openStore(filePath);
        assert.equal((yield* reloaded.ports("alpha")).localPort, 45_002);
        assert.equal((yield* reloaded.ports("beta")).remotePort, 48_002);
      }),
    ),
  );

  it.effect("persists the enable flag", () =>
    withStateDir((stateDir) =>
      Effect.gen(function* () {
        const filePath = `${stateDir}/ssh-link-routes.json`;
        yield* (yield* openStore(filePath)).setEnabled(false);
        assert.isFalse(yield* (yield* openStore(filePath)).enabled);
      }),
    ),
  );

  it.effect.each(["writeFileString", "rename"] as const)(
    "setEnabled fails when the %s of the flag fails; disabling still applies in memory",
    (method) =>
      withStateDir((stateDir) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const filePath = `${stateDir}/ssh-link-routes.json`;
          const failingFileSystem = yield* failing(method);
          for (const [enabledBefore, requested] of [
            [true, false],
            [false, true],
          ] as const) {
            yield* fileSystem.writeFileString(
              filePath,
              JSON.stringify({ enabled: enabledBefore, routes: {} }),
            );
            const store = yield* openStore(filePath).pipe(
              Effect.provideService(FileSystem.FileSystem, failingFileSystem),
            );
            const error = yield* Effect.flip(store.setEnabled(requested));
            assert.equal(error._tag, "PlatformError");
            assert.isFalse(yield* store.enabled);
            assert.equal(yield* (yield* openStore(filePath)).enabled, enabledBefore);
          }
        }),
      ),
  );

  it.effect.each(["writeFileString", "rename"] as const)(
    "a moved port is used and logged when the %s of the move fails",
    (method) =>
      withStateDir((stateDir) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const filePath = `${stateDir}/ssh-link-routes.json`;
          yield* fileSystem.writeFileString(
            filePath,
            JSON.stringify({ enabled: true, routes: { devbox: seededRoute(45_001, 46_001) } }),
          );
          const warnings: unknown[] = [];
          const store = yield* openStore(filePath).pipe(
            Effect.provideService(FileSystem.FileSystem, yield* failing(method)),
          );
          const moved = yield* store
            .moveLocalPort("devbox")
            .pipe(Effect.provide(warningsLogger(warnings)));
          assert.equal(moved.localPort, 45_002);
          assert.equal((yield* store.ports("devbox")).localPort, 45_002);
          assert.equal(
            (warnings[0] as ReadonlyArray<unknown> | undefined)?.[0],
            "ssh.linkRoute.store.writeFailed",
          );
          assert.equal((yield* (yield* openStore(filePath)).ports("devbox")).localPort, 45_001);
        }),
      ),
  );
});

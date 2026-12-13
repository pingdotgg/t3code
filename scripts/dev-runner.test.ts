// oxlint-disable effecttsgo/node-builtin-import -- builds real worktree layouts on disk.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { createDevRunnerEnv, resolveModePortOffsets, runDevRunnerWithInput } from "./dev-runner.ts";
import * as ByteSize from "effect/ByteSize";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";

const emptyConfigLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
const netServiceLayer = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(49_152),
  findAvailablePort: (port) => Effect.succeed(port),
});

function mockProcess(exit: number | PlatformError.PlatformError) {
  const exitCode =
    typeof exit === "number"
      ? Effect.succeed(ChildProcessSpawner.ExitCode(exit))
      : Effect.fail(exit);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The runner locks its home on disk, so tests never point it at a shared path.
const devServerHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-dev-runner-"));
afterAll(() => NodeFS.rmSync(devServerHome, { recursive: true, force: true }));

const devServerInput = {
  mode: "dev:server",
  t3Home: devServerHome,
  browser: undefined,
  autoBootstrapProjectFromCwd: undefined,
  logWebSocketEvents: undefined,
  host: undefined,
  port: 13_773,
  devUrl: undefined,
  dryRun: false,
  share: false,
  built: false,
  runArgs: ["--inspect", "secret-token-value"],
} as const;

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("createDevRunnerEnv", () => {
    it.effect.each(["dev", "dev:web", "dev:desktop"] as const)(
      "pins Vite to the host of the URL it announces in %s mode",
      (mode) =>
        Effect.gen(function* () {
          // An inherited value, like one from .env, must not move Vite's bind.
          const env = yield* createDevRunnerEnv({
            mode,
            baseEnv: { T3CODE_DEV_WEB_HOST: "::1" },
            serverOffset: 0,
            webOffset: 0,
            t3Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });
          assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
          assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        }),
    );

    it.effect("strips inherited service-launcher context", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: {
            VITE_HTTP_URL: "http://localhost:1234",
            VITE_WS_URL: "ws://localhost:1234",
          },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_HTTP_URL, undefined);
        assert.equal(env.VITE_WS_URL, undefined);
        assert.equal(env.T3CODE_PORT, "13773");
        // Vite binds 127.0.0.1; a `localhost` pairing link could open another account's ::1.
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        // Vite binds this even when a HOST from .env would point it elsewhere.
        assert.equal(env.T3CODE_DEV_WEB_HOST, "127.0.0.1");
        assert.equal(env.T3CODE_SINGLE_ORIGIN_DEV, "1");
      }),
    );

    it.effect("drops an inherited T3CODE_HOST and T3CODE_LAN from a parent T3 server", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: { T3CODE_PORT: "3773", T3CODE_HOST: "0.0.0.0", T3CODE_LAN: "true" },
          serverOffset: 0,
          webOffset: 0,
          t3Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.T3CODE_PORT, "13773");
        assert.equal(env.T3CODE_HOST, undefined);
        assert.equal(env.T3CODE_LAN, undefined);
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect("uses a shared fallback offset for dev mode", () =>
      Effect.gen(function* () {
        const taken = new Set([13773, 5733]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          hasExplicitServerPort: false,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 1, webOffset: 1 });
      }),
    );
  });

  describe("runDevRunnerWithInput", () => {
    it.effect("expands a home-relative T3 home the way the server does", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homeFor = (t3Home: string) =>
          createDevRunnerEnv({
            mode: "dev",
            baseEnv: {},
            serverOffset: 0,
            webOffset: 0,
            t3Home,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
            Effect.map((env) => env.T3CODE_HOME),
          );

        assert.equal(yield* homeFor("~/t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~"), "/home/dev");
        assert.equal(yield* homeFor("~\\t3-dev"), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("  ~/t3-dev  "), path.join("/home/dev", "t3-dev"));
        assert.equal(yield* homeFor("~someone/t3-dev"), path.resolve("~someone/t3-dev"));
        assert.equal(yield* homeFor("relative/t3-dev"), path.resolve("relative/t3-dev"));
        assert.equal(yield* homeFor("/tmp/t3-dev"), path.resolve("/tmp/t3-dev"));
        // An explicit ~/.t3 would put state in the live userdata; leaving it implicit selects ~/.t3/dev.
        assert.equal(yield* homeFor("~/.t3"), undefined);
        assert.equal(yield* homeFor("/home/dev/.t3/"), undefined);
      }),
    );

    // A shared origin means a remote browser, where unbundled dev's
    // per-module waterfall pays a tailnet round trip per import level. The
    // runner defaults bundled dev on for the spawned stack, but only
    // defaults: an explicit T3CODE_BUNDLED_DEV (even "0") must pass through.
    describe("--share spawn wiring", () => {
      const shareSpawned = (input: {
        readonly ambientBundledDev?: string | undefined;
        readonly built?: boolean;
        readonly host?: string;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          let vpArgs: ReadonlyArray<string> = [];
          const tailscaleCalls: Array<ReadonlyArray<string>> = [];
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const spawned = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options?: { readonly env?: Record<string, string | undefined> };
              };
              if (spawned.command === "vp") {
                captured = spawned.options?.env;
                vpArgs = spawned.args;
                return Effect.succeed(mockProcess(0));
              }
              tailscaleCalls.push(spawned.args);
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(2),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: spawned.args.includes("status")
                    ? Stream.make(
                        new TextEncoder().encode(
                          JSON.stringify({ Self: { DNSName: "host.example.ts.net." } }),
                        ),
                      )
                    : Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }),
          );

          yield* runDevRunnerWithInput({
            ...devServerInput,
            mode: "dev",
            port: undefined,
            share: true,
            built: input.built ?? false,
            host: input.host,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientBundledDev === undefined
                ? {}
                : { T3CODE_BUNDLED_DEV: input.ambientBundledDev },
            ),
          );

          return { env: captured, vpArgs, tailscaleCalls };
        });

      it.effect("--built --host :: targets the IPv6 loopback a v6-only wildcard answers on", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "::" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://[::1]:${env?.T3CODE_PORT}`);
        }),
      );

      // The server binds 127.0.0.1 for `localhost`; the name could reach another account's ::1.
      it.effect("--built --host localhost targets the backend's numeric loopback", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "localhost" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://127.0.0.1:${env?.T3CODE_PORT}`);
        }),
      );
    });

    describe("t3 home precedence", () => {
      const makeWorktree = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devrunner-")),
          );
          NodeFS.writeFileSync(
            NodePath.join(root, ".git"),
            "gitdir: /elsewhere/.git/worktrees/x\n",
          );
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      const spawnedHome = (input: {
        readonly t3Home: string | undefined;
        readonly cwd: string;
        readonly ambientHome: string | undefined;
        readonly seed?: boolean;
        readonly runArgs?: readonly string[];
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              captured = (
                command as {
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                }
              ).options?.env;
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({
            ...devServerInput,
            t3Home: input.t3Home,
            seed: input.seed,
            runArgs: input.runArgs ?? devServerInput.runArgs,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, input.cwd),
            // No ~/.t3 here, so these runs never seed from this machine's install.
            Effect.provideService(HostProcess.HomeDirectory, NodePath.join(input.cwd, "home")),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientHome === undefined ? {} : { T3CODE_HOME: input.ambientHome },
            ),
            // Each invocation models a separate runner exiting and releasing its state lock.
            Effect.scoped,
          );

          return captured?.T3CODE_HOME;
        });

      it.effect("prefers an explicit --home-dir over the worktree default", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const explicitHome = path.join(root, "explicit-home");
          const home = yield* spawnedHome({
            t3Home: explicitHome,
            cwd: root,
            ambientHome: path.join(root, "ambient-home"),
          });
          assert.equal(home, explicitHome);
        }).pipe(Effect.scoped),
      );

      it.effect("treats a blank --home-dir as unset rather than as a selection", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            t3Home: "   ",
            cwd: root,
            ambientHome: path.join(root, "ambient-home"),
          });
          assert.equal(home, path.join(path.resolve(root), ".t3"));
        }).pipe(Effect.scoped),
      );

      it.effect("prefers the worktree .t3 over an ambient T3CODE_HOME", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            t3Home: undefined,
            cwd: root,
            ambientHome: path.join(root, "ambient-home"),
          });
          assert.equal(home, path.join(path.resolve(root), ".t3"));
        }).pipe(Effect.scoped),
      );

      it.effect("allows T3CODE_HOME to name the current isolated worktree home", () =>
        Effect.gen(function* () {
          const root = yield* makeWorktree;
          const home = NodePath.join(root, ".t3");
          assert.equal(
            yield* spawnedHome({
              t3Home: undefined,
              cwd: root,
              ambientHome: home,
              seed: false,
            }),
            NodePath.join(NodeFS.realpathSync(root), ".t3"),
          );
        }).pipe(Effect.scoped),
      );

      it.effect("allows an ambient alias of the same isolated worktree home", () =>
        Effect.gen(function* () {
          const root = yield* makeWorktree;
          const alias = NodePath.join(root, "alias");
          NodeFS.symlinkSync(root, alias, "junction");
          assert.equal(
            yield* spawnedHome({
              t3Home: undefined,
              cwd: root,
              ambientHome: NodePath.join(alias, ".t3"),
              seed: false,
            }),
            NodePath.join(root, ".t3"),
          );
        }).pipe(Effect.scoped),
      );

      it.effect("validates an explicit worktree home from another checkout", () =>
        Effect.gen(function* () {
          const root = yield* makeWorktree;
          const other = yield* makeWorktree;
          const main = NodePath.join(root, "main");
          const alias = NodePath.join(root, "alias");
          const stopped = NodePath.join(root, "stopped-server");
          NodeFS.mkdirSync(NodePath.join(main, ".git"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(stopped, "userdata"), { recursive: true });
          NodeFS.symlinkSync(other, alias, "junction");
          const t3Home = NodePath.join(alias, ".t3");
          const otherHome = NodePath.join(other, ".t3");
          const isolatedHome = NodePath.join(other, "isolated-home");
          for (const cwd of [main, root]) {
            const input = { t3Home, cwd, ambientHome: undefined, seed: false };
            assert.equal(yield* spawnedHome(input), otherHome);
            // The successful run materializes its state lock under this path.
            NodeFS.renameSync(otherHome, isolatedHome);
            NodeFS.symlinkSync(stopped, otherHome, "junction");
            const error = yield* spawnedHome(input).pipe(Effect.flip);
            assert.match(error.message, /Refusing to modify a live T3 Code database/);
            NodeFS.unlinkSync(otherHome);
            NodeFS.renameSync(isolatedHome, otherHome);
          }
        }).pipe(Effect.scoped),
      );

      it.effect("starts implicit dev state even after relocating the default home", () =>
        Effect.gen(function* () {
          const root = yield* makeWorktree;
          const defaultHome = NodePath.join(root, "home", ".t3");
          const relocatedHome = NodePath.join(root, "relocated-home");
          NodeFS.mkdirSync(NodePath.dirname(defaultHome));
          NodeFS.mkdirSync(relocatedHome);
          NodeFS.symlinkSync(relocatedHome, defaultHome, "junction");
          const userdata = NodePath.join(defaultHome, "userdata");
          NodeFS.mkdirSync(userdata, { recursive: true });
          const db = NodePath.join(userdata, "statev2.sqlite");
          NodeFS.writeFileSync(db, "preserve userdata");
          const input = { t3Home: "~/.t3", cwd: root, ambientHome: defaultHome, seed: false };
          assert.isUndefined(yield* spawnedHome(input));

          const dev = NodePath.join(defaultHome, "dev");
          NodeFS.renameSync(dev, NodePath.join(defaultHome, "isolated-dev"));
          NodeFS.symlinkSync(userdata, dev, "junction");
          const linkedDir = yield* spawnedHome(input).pipe(Effect.flip);
          assert.match(linkedDir.message, /Refusing to modify a live T3 Code database/);
          NodeFS.unlinkSync(dev);
          NodeFS.mkdirSync(dev);
          NodeFS.linkSync(db, NodePath.join(dev, "statev2.sqlite"));
          const linkedFile = yield* spawnedHome(input).pipe(Effect.flip);
          assert.match(linkedFile.message, /Refusing to modify a live T3 Code database/);
          assert.equal(NodeFS.readFileSync(db, "utf8"), "preserve userdata");
        }).pipe(Effect.scoped),
      );

      it.effect.each([{ runArgs: ["--base-dir", "/other"] }, { runArgs: ["--base-dir=/other"] }])(
        "refuses a passthrough base-dir override: $runArgs",
        ({ runArgs }) =>
          Effect.gen(function* () {
            const root = yield* makeWorktree;
            const error = yield* spawnedHome({
              t3Home: undefined,
              cwd: root,
              ambientHome: undefined,
              seed: false,
              runArgs,
            }).pipe(Effect.flip);
            assert.include(error.message, "--home-dir");
          }).pipe(Effect.scoped),
      );

      it.effect.each(["known live home", "unconfigured service home"])(
        "refuses seeded userdata redirected to %s even with --no-seed",
        (target) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* makeWorktree;
            const liveState =
              target === "known live home"
                ? path.join(root, "home", ".t3", "userdata")
                : path.join(root, "service", "userdata");
            const worktreeHome = path.join(root, ".t3");
            yield* fs.makeDirectory(liveState, { recursive: true });
            yield* fs.writeFileString(path.join(liveState, "statev2.sqlite"), "live data");
            yield* fs.makeDirectory(path.join(liveState, "secrets"));
            yield* fs.makeDirectory(worktreeHome, { recursive: true });
            NodeFS.symlinkSync(liveState, path.join(worktreeHome, "userdata"), "junction");

            const error = yield* spawnedHome({
              t3Home: undefined,
              cwd: root,
              ambientHome: undefined,
              seed: false,
            }).pipe(Effect.flip);
            assert.match(error.message, /Refusing to modify a live T3 Code database/);
          }).pipe(Effect.scoped),
      );

      it.effect("does not start if seeding fails after userdata is redirected", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = path.join(root, "home");
          const liveState = path.join(home, ".t3", "userdata");
          const worktreeHome = path.join(root, ".t3");
          yield* fs.makeDirectory(liveState, { recursive: true });
          yield* fs.makeDirectory(worktreeHome, { recursive: true });
          yield* fs.writeFileString(path.join(liveState, "statev2.sqlite"), "live data");
          let attemptedBackend = false;
          const spawner = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              Effect.sync(() => {
                const { command: executable, args } = command as unknown as {
                  readonly command: string;
                  readonly args: readonly string[];
                };
                if (args.some((arg) => arg.endsWith("migrate-dev-db.ts"))) {
                  const userdata = path.join(worktreeHome, "userdata");
                  // Move the fixture's locked directory aside rather than discarding its lock.
                  NodeFS.renameSync(userdata, path.join(worktreeHome, "isolated-userdata"));
                  NodeFS.symlinkSync(liveState, userdata, "junction");
                  return mockProcess(1);
                }
                if (executable === "vp") attemptedBackend = true;
                return mockProcess(0);
              }),
            ),
          );
          const error = yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawner)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, root),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, {}),
            Effect.flip,
          );
          assert.match(error.message, /Refusing to modify a live T3 Code database/);
          assert.isFalse(attemptedBackend);
          assert.deepEqual(NodeFS.readdirSync(liveState), ["statev2.sqlite"]);
          assert.equal(
            NodeFS.readFileSync(path.join(liveState, "statev2.sqlite"), "utf8"),
            "live data",
          );
        }).pipe(Effect.scoped),
      );

      it.effect("seeds a worktree database from ~/.t3 only when it has none", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = path.join(root, "home");
          NodeFS.mkdirSync(path.join(home, ".t3", "userdata"), { recursive: true });
          NodeFS.writeFileSync(path.join(home, ".t3", "userdata", "statev2.sqlite"), "");

          const spawnedCalls = (seed: boolean | undefined, ambientHome?: string) =>
            Effect.gen(function* () {
              const spawned: Array<{
                readonly args: ReadonlyArray<string>;
                readonly env: NodeJS.ProcessEnv | undefined;
              }> = [];
              const spawnerLayer = Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  const raw = command as unknown as {
                    readonly args: ReadonlyArray<string>;
                    readonly options?: { readonly env?: NodeJS.ProcessEnv };
                  };
                  spawned.push({ args: raw.args, env: raw.options?.env });
                  return Effect.succeed(mockProcess(0));
                }),
              );
              yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined, seed }).pipe(
                Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.WorkingDirectory, root),
                Effect.provideService(HostProcess.HomeDirectory, home),
                Effect.provideService(
                  HostProcess.Environment,
                  ambientHome === undefined ? {} : { T3CODE_HOME: ambientHome },
                ),
                // Each test invocation acts as a runner that releases its state lock.
                Effect.scoped,
              );
              return spawned.filter(({ args }) =>
                args.some((arg) => arg.endsWith("migrate-dev-db.ts")),
              );
            });

          assert.deepStrictEqual(yield* spawnedCalls(false), []);
          const [seedCall] = yield* spawnedCalls(undefined);
          assert.includeMembers(
            [...(seedCall?.args ?? [])],
            ["--base-dir", path.join(root, ".t3")],
          );
          assert.equal(seedCall?.env?.T3CODE_HOME, undefined);
          const [ambientSeedCall] = yield* spawnedCalls(undefined, "/opt/live-t3");
          assert.equal(ambientSeedCall?.env?.T3CODE_HOME, path.resolve(root, "/opt/live-t3"));
          const [homeSeedCall] = yield* spawnedCalls(undefined, "~/live-t3");
          assert.equal(homeSeedCall?.env?.T3CODE_HOME, path.join(home, "live-t3"));
          const [relativeAmbientSeedCall] = yield* spawnedCalls(undefined, "relative-live-home");
          assert.equal(
            relativeAmbientSeedCall?.env?.T3CODE_HOME,
            path.resolve(root, "relative-live-home"),
          );

          // Either database means the worktree already has data.
          for (const name of ["state.sqlite", "statev2.sqlite"]) {
            const file = path.join(root, ".t3", "userdata", name);
            NodeFS.mkdirSync(path.dirname(file), { recursive: true });
            NodeFS.writeFileSync(file, "");
            assert.deepStrictEqual(yield* spawnedCalls(undefined), []);
            NodeFS.rmSync(file);
          }
        }).pipe(Effect.scoped),
      );

      it.effect.each([
        { sourceBytes: 500 * 1024 * 1024 - 1, shouldSeed: true },
        { sourceBytes: 500 * 1024 * 1024, shouldSeed: true },
        { sourceBytes: 500 * 1024 * 1024 + 1, shouldSeed: false },
      ])(
        "checks source size before seeding an empty worktree: $sourceBytes bytes",
        ({ sourceBytes, shouldSeed }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* makeWorktree;
            const home = path.join(root, "home");
            const source = path.join(home, ".t3", "userdata", "statev2.sqlite");
            NodeFS.mkdirSync(path.dirname(source), { recursive: true });
            NodeFS.writeFileSync(source, "");
            const spawned: Array<ReadonlyArray<string>> = [];
            const warnings: Array<string> = [];
            const spawnerLayer = Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) => {
                spawned.push((command as unknown as { readonly args: ReadonlyArray<string> }).args);
                return Effect.succeed(mockProcess(0));
              }),
            );

            yield* runDevRunnerWithInput({ ...devServerInput, t3Home: undefined }).pipe(
              Effect.provide([
                emptyConfigLayer,
                netServiceLayer,
                spawnerLayer,
                Logger.layer([
                  Logger.make((options) => {
                    if (options.logLevel === "Warn") warnings.push(String(options.message));
                  }),
                ]),
              ]),
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                stat: (file) =>
                  fs
                    .stat(file)
                    .pipe(
                      Effect.map((info) =>
                        file === source ? { ...info, size: ByteSize.bytes(sourceBytes) } : info,
                      ),
                    ),
              }),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.WorkingDirectory, root),
              Effect.provideService(HostProcess.HomeDirectory, home),
              Effect.provideService(HostProcess.Environment, {}),
            );

            assert.equal(
              spawned.some((args) => args.some((arg) => arg.endsWith("migrate-dev-db.ts"))),
              shouldSeed,
            );
            assert.deepStrictEqual(spawned.at(-1), [
              "run",
              "--filter=t3",
              "dev",
              ...devServerInput.runArgs,
            ]);
            if (shouldSeed) {
              assert.deepStrictEqual(warnings, []);
            } else {
              assert.lengthOf(warnings, 1);
              assert.include(warnings[0]!, source);
              assert.include(warnings[0]!, "skipping automatic database seeding");
              assert.include(warnings[0]!, "vp run migrate-dev-db");
            }
          }).pipe(Effect.scoped),
      );

      it.effect("falls back to an ambient T3CODE_HOME outside a worktree", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* fs.makeTempDirectoryScoped();
          const ambientHome = path.join(yield* fs.realPath(cwd), "standalone", ".t3");
          const home = yield* spawnedHome({
            t3Home: undefined,
            cwd,
            ambientHome,
          });
          assert.equal(home, ambientHome);
        }).pipe(Effect.scoped),
      );
    });
  });
});

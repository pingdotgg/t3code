import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopLiveBuildState } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { DesktopBackendStartConfig } from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopLiveBuild from "./DesktopLiveBuild.ts";
import * as DesktopLiveBuildUpgrade from "./DesktopLiveBuildUpgrade.ts";

/** The two halves of a server dist, as the content of one file each. */
interface Dist {
  readonly server: string;
  readonly client: string;
}

const bundled: Dist = { server: "server-1", client: "client-1" };

const writeFile = Effect.fn("writeFile")(function* (filePath: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

// Packaging replaces the build's icons with branded ones; a build in the checkout has the defaults.
const BRANDED_ICON = "branded icon";
const BUILT_ICON = "the build's default icon";

const writeDist = Effect.fn("writeDist")(function* (distDir: string, dist: Dist, icon: string) {
  const path = yield* Path.Path;
  yield* writeFile(path.join(distDir, "bin.mjs"), dist.server);
  yield* writeFile(path.join(distDir, "client", "index.html"), dist.client);
  yield* writeFile(path.join(distDir, "client", "favicon.ico"), icon);
});

const backendConfig = (entryPath: string): DesktopBackendStartConfig => ({
  executablePath: "/electron",
  args: [],
  entryPath,
  cwd: "/server",
  env: {},
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3774,
    t3Home: "/tmp/t3",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: false,
  preflightFailure: Option.none(),
});

interface Harness {
  readonly upgrade: DesktopLiveBuildUpgrade.DesktopLiveBuildUpgrade["Service"];
  readonly liveBuild: DesktopLiveBuild.DesktopLiveBuild["Service"];
  /** The source checkout: what its next build produces, and how that build ends. */
  readonly checkout: {
    dist: Dist;
    exitCode: number;
    output: string;
    shellChanged: boolean;
    /** The remote branch the checkout follows, and what a pull of it would bring. */
    readonly remote: {
      /** False for a branch that follows nothing. */
      tracked: boolean;
      reachable: boolean;
      behind: number;
      ahead: number;
      /** The checkout has uncommitted changes to tracked files. */
      dirty: boolean;
      /** The lockfile the new commits carry; none when they leave it alone. */
      lockfile: Option.Option<string>;
    };
    installExitCode: number;
    /** Every command that fetches, changes the checkout or builds it, in order. */
    readonly commands: Array<string>;
    /** Set to keep the next build running until it is released. */
    hold: Option.Option<{
      readonly started: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    }>;
  };
  readonly backend: {
    /** The server entry of each backend start, in order. */
    readonly starts: Array<string>;
    stops: number;
    /** False for a backend that cannot start, which the pool rejects after its third try. */
    startsUp: boolean;
  };
  readonly window: { reloads: number; readonly statuses: Array<DesktopLiveBuildState["status"]> };
}

/** A packaged app and its source checkout in a temporary directory, around a fake build. */
const withUpgrade = <A, E>(
  test: (harness: Harness) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  options: { readonly sourceRecorded?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-live-upgrade-" });
    const sourceRoot = path.join(base, "source");
    const appRoot = path.join(base, "app");
    yield* writeFile(path.join(sourceRoot, "package.json"), "{}");
    yield* writeFile(
      path.join(appRoot, "package.json"),
      JSON.stringify(
        options.sourceRecorded === false
          ? {}
          : {
              t3codeLiveBuildSource: sourceRoot,
              t3codeLiveBuildShellId: "shell-a",
              t3codeCommitHash: "0123456789ab",
            },
      ),
    );
    yield* writeDist(path.join(appRoot, "apps", "server", "dist"), bundled, BRANDED_ICON);

    const checkout: Harness["checkout"] = {
      dist: bundled,
      exitCode: 0,
      output: "",
      shellChanged: false,
      remote: {
        tracked: false,
        reachable: true,
        behind: 0,
        ahead: 0,
        dirty: false,
        lockfile: Option.none(),
      },
      installExitCode: 0,
      commands: [],
      hold: Option.none(),
    };
    const backend: Harness["backend"] = { starts: [], stops: 0, startsUp: true };
    const window: Harness["window"] = { reloads: 0, statuses: [] };

    const runCommand = (command: string, args: ReadonlyArray<string>) => {
      if (command === "git") {
        if (args.includes("rev-parse")) {
          return Effect.succeed({ exitCode: 0, output: "abc123def456\n" });
        }
        if (args.includes("status")) {
          return Effect.succeed({ exitCode: 0, output: checkout.remote.dirty ? " M file\n" : "" });
        }
        if (args.includes("diff")) {
          return Effect.succeed({ exitCode: checkout.shellChanged ? 1 : 0, output: "" });
        }
        if (args.includes("symbolic-ref")) return Effect.succeed({ exitCode: 0, output: "main\n" });
        if (args.includes("for-each-ref")) {
          return Effect.succeed({
            exitCode: 0,
            output: checkout.remote.tracked ? "origin\trefs/heads/main\torigin/main\n" : "\t\t\n",
          });
        }
        if (args.includes("fetch")) {
          checkout.commands.push(`git fetch ${args.slice(-2).join(" ")}`);
          return Effect.succeed({ exitCode: checkout.remote.reachable ? 0 : 128, output: "" });
        }
        if (args.includes("rev-list")) {
          return Effect.succeed({
            exitCode: 0,
            output: `${checkout.remote.ahead}\t${checkout.remote.behind}\n`,
          });
        }
        if (args.includes("merge")) {
          checkout.commands.push("git merge");
          return Effect.gen(function* () {
            if (Option.isSome(checkout.remote.lockfile)) {
              yield* fileSystem.writeFileString(
                path.join(sourceRoot, "pnpm-lock.yaml"),
                checkout.remote.lockfile.value,
              );
            }
            checkout.remote.behind = 0;
            checkout.remote.lockfile = Option.none();
            return { exitCode: 0, output: "" };
          }).pipe(Effect.orDie);
        }
      }
      if (
        command === path.join(sourceRoot, "node_modules", ".bin", "vp") &&
        args[0] === "install"
      ) {
        checkout.commands.push(`vp ${args.join(" ")}`);
        return Effect.succeed({
          exitCode: checkout.installExitCode,
          output: checkout.installExitCode === 0 ? "" : "ERR_PNPM_OUTDATED_LOCKFILE\n",
        });
      }
      if (command === path.join(sourceRoot, "node_modules", ".bin", "vp")) {
        checkout.commands.push("vp build");
        return Effect.gen(function* () {
          if (Option.isSome(checkout.hold)) {
            yield* Deferred.succeed(checkout.hold.value.started, undefined);
            yield* Deferred.await(checkout.hold.value.release);
          }
          if (checkout.exitCode === 0) {
            yield* writeDist(
              path.join(sourceRoot, "apps", "server", "dist"),
              checkout.dist,
              BUILT_ICON,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
          }
          return { exitCode: checkout.exitCode, output: checkout.output };
        });
      }
      return Effect.die(`unexpected command: ${command} ${args.join(" ")}`);
    };
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") {
          return yield* Effect.die("Expected a standard command");
        }
        const { exitCode, output } = yield* runCommand(command.command, command.args.map(String));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.empty,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );

    return yield* Effect.gen(function* () {
      const liveBuild = yield* DesktopLiveBuild.DesktopLiveBuild;
      let desiredRunning = true;
      let config = Option.none<DesktopBackendStartConfig>();
      // Like the real backend, each start runs the server entry that is active at that moment.
      const start = liveBuild.backendEntryPath.pipe(
        Effect.map((entryPath) => {
          desiredRunning = true;
          backend.starts.push(entryPath);
          config = Option.some(backendConfig(entryPath));
        }),
      );
      const instance: DesktopBackendPool.DesktopBackendInstance = {
        id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
        label: Effect.succeed("Local"),
        start,
        stop: () =>
          Effect.sync(() => {
            desiredRunning = false;
            backend.stops += 1;
          }),
        currentConfig: Effect.sync(() => config),
        snapshot: Effect.sync(() => ({
          desiredRunning,
          ready: false,
          activePid: Option.none(),
          restartAttempt: 0,
          restartScheduled: false,
        })),
        // The pool rejects a build whose backend keeps failing, and restarts onto what is left.
        waitForReady: () =>
          backend.startsUp
            ? Effect.succeed(true)
            : liveBuild
                .rejectActive("exited with code 1")
                .pipe(Effect.andThen(start), Effect.as(false)),
      };
      const upgrade = yield* DesktopLiveBuildUpgrade.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            DesktopBackendPool.layerTest([instance]),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.mock(DesktopWindow.DesktopWindow, {
              runMainContentsCommand: (command) =>
                Effect.sync(() => {
                  if (command === "reload") window.reloads += 1;
                }),
            }),
            Layer.mock(ElectronWindow.ElectronWindow, {
              sendAll: (channel, state) =>
                Effect.sync(() => {
                  if (channel === IpcChannels.LIVE_BUILD_STATE_CHANNEL) {
                    window.statuses.push((state as DesktopLiveBuildState).status);
                  }
                }),
            }),
            Layer.mock(DesktopShellEnvironment.DesktopShellEnvironment, {
              installIntoProcess: Effect.succeed(true),
            }),
          ),
        ),
      );
      return yield* test({ upgrade, liveBuild, checkout, backend, window });
    }).pipe(
      Effect.provide(
        DesktopLiveBuild.layer.pipe(
          Layer.provideMerge(
            DesktopEnvironment.layer({
              dirname: "/repo/apps/desktop/dist-electron",
              homeDirectory: base,
              // Not macOS, so staging copies with the file system and not with /bin/cp.
              platform: "linux",
              processArch: "x64",
              appVersion: "1.2.3",
              appPath: appRoot,
              isPackaged: true,
              resourcesPath: "/missing/resources",
              runningUnderArm64Translation: false,
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  DesktopConfig.layerTest({ T3CODE_HOME: path.join(base, "home") }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("DesktopLiveBuildUpgrade", () => {
  it.effect("applies a client-only build by reloading the window", () =>
    withUpgrade(({ upgrade, liveBuild, checkout, backend, window }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        assert.isTrue((yield* upgrade.getState).available);
        checkout.dist = { server: "server-1", client: "client-2" };

        const result = yield* upgrade.upgrade;

        assert.strictEqual(result.outcome, "applied");
        assert.strictEqual(result.state.status, "idle");
        assert.strictEqual(result.state.active?.sourceCommit, "abc123def456");
        assert.isFalse(result.state.shellOutdated);
        assert.deepStrictEqual(window.statuses, ["pulling", "building", "idle"]);
        // A branch that follows nothing is built as it is.
        assert.deepStrictEqual(checkout.commands, ["vp build"]);
        assert.isNull(result.state.upstream);
        assert.isNull(result.state.behind);
        assert.strictEqual(window.reloads, 1);
        assert.strictEqual(backend.stops, 0);
        // The window loads the staged client; the staged server finds the checkout's packages.
        const clientDir = yield* liveBuild.clientAssetsDir;
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(clientDir, "index.html")),
          "client-2",
        );
        // The window keeps the app's branded icons and not the build's defaults.
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(clientDir, "favicon.ico")),
          BRANDED_ICON,
        );
        assert.isTrue(
          (yield* fileSystem.readLink(
            path.join(path.dirname(yield* liveBuild.serverDistDir), "node_modules"),
          )).endsWith(path.join("source", "apps", "server", "node_modules")),
        );
      }),
    ),
  );

  // The build's icons differ from the bundle's branded ones, which must not count as a change.
  it.effect("changes nothing when the checkout builds what already runs", () =>
    withUpgrade(({ upgrade, liveBuild, window }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const result = yield* upgrade.upgrade;

        assert.strictEqual(result.outcome, "unchanged");
        assert.isNull(result.state.active);
        assert.strictEqual(window.reloads, 0);
        // The build that changed nothing is not kept.
        assert.deepStrictEqual(
          yield* fileSystem.readDirectory(path.dirname(liveBuild.stagedBuildDir("any"))),
          [],
        );
      }),
    ),
  );

  it.effect("holds a server change until the backend restart is asked for", () =>
    withUpgrade(({ upgrade, liveBuild, checkout, backend, window }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        checkout.dist = { server: "server-2", client: "client-2" };
        checkout.shellChanged = true;

        const staged = yield* upgrade.upgrade;
        assert.strictEqual(staged.outcome, "restart-required");
        assert.strictEqual(staged.state.status, "restart-required");
        assert.isNotNull(staged.state.pending);
        assert.isNull(staged.state.active);
        assert.isTrue(staged.state.shellOutdated);
        assert.strictEqual(backend.stops, 0);
        assert.strictEqual(window.reloads, 0);
        assert.strictEqual(yield* liveBuild.serverDistDir, liveBuild.bundledServerDistDir);

        const restarted = yield* upgrade.restart;
        assert.strictEqual(restarted.outcome, "applied");
        assert.strictEqual(restarted.state.active?.id, staged.state.pending?.id);
        assert.isNull(restarted.state.pending);
        assert.deepStrictEqual(backend.starts, [
          path.join(liveBuild.stagedServerDistDir(staged.state.pending!.id), "bin.mjs"),
        ]);
        assert.strictEqual(window.reloads, 1);
        assert.deepStrictEqual(window.statuses, [
          "pulling",
          "building",
          "restart-required",
          "restarting",
          "idle",
        ]);
        assert.strictEqual((yield* upgrade.restart).outcome, "unchanged");
      }),
    ),
  );

  it.effect("keeps running the build before when the new backend cannot start", () =>
    withUpgrade(({ upgrade, liveBuild, checkout, backend, window }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        checkout.dist = { server: "server-2", client: "client-2" };
        yield* upgrade.upgrade;
        const working = (yield* upgrade.restart).state.active;
        yield* TestClock.adjust(Duration.seconds(1));

        checkout.dist = { server: "server-3", client: "client-3" };
        const broken = (yield* upgrade.upgrade).state.pending;
        backend.startsUp = false;
        const result = yield* upgrade.restart;

        assert.strictEqual(result.outcome, "failed");
        assert.strictEqual(result.state.status, "idle");
        assert.isNull(result.state.pending);
        assert.deepStrictEqual(result.state.active, working);
        assert.isTrue(result.state.message?.endsWith("\nexited with code 1"));
        assert.strictEqual(
          backend.starts.at(-1),
          path.join(liveBuild.stagedServerDistDir(working!.id), "bin.mjs"),
        );
        // The backend pool reloads the window once the earlier build is up again.
        assert.strictEqual(window.reloads, 1);

        // The next upgrade clears out the build that could not start.
        backend.startsUp = true;
        yield* TestClock.adjust(Duration.seconds(1));
        checkout.dist = { server: "server-2", client: "client-4" };
        assert.strictEqual((yield* upgrade.upgrade).outcome, "applied");
        assert.isFalse(yield* fileSystem.exists(liveBuild.stagedBuildDir(broken!.id)));
        assert.isNull((yield* upgrade.getState).message);
      }),
    ),
  );

  it.effect("reports a failed build with the end of its output", () =>
    withUpgrade(({ upgrade, checkout, window }) =>
      Effect.gen(function* () {
        checkout.exitCode = 1;
        checkout.output = `${Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n")}\nerror TS2322: wrong type\n`;

        const result = yield* upgrade.upgrade;

        assert.strictEqual(result.outcome, "failed");
        assert.strictEqual(result.state.status, "idle");
        assert.isNull(result.state.active);
        const lines = result.state.message?.split("\n") ?? [];
        assert.strictEqual(lines[0], "The build failed (exit code 1).");
        assert.strictEqual(lines.at(-1), "error TS2322: wrong type");
        assert.strictEqual(lines.length, 13);
        assert.strictEqual(window.reloads, 0);

        // The failure is gone once a build works again.
        checkout.exitCode = 0;
        checkout.dist = { server: "server-1", client: "client-2" };
        assert.isNull((yield* upgrade.upgrade).state.message);
      }),
    ),
  );

  it.effect("returns to the bundled version", () =>
    withUpgrade(({ upgrade, liveBuild, checkout, backend, window }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        assert.strictEqual((yield* upgrade.useBundled).outcome, "unchanged");
        checkout.dist = { server: "server-2", client: "client-2" };
        yield* upgrade.upgrade;
        yield* upgrade.restart;

        const result = yield* upgrade.useBundled;

        assert.strictEqual(result.outcome, "applied");
        assert.isNull(result.state.active);
        assert.strictEqual(
          backend.starts.at(-1),
          path.join(liveBuild.bundledServerDistDir, "bin.mjs"),
        );
        assert.strictEqual(window.reloads, 2);
      }),
    ),
  );

  it.effect("answers busy while another upgrade runs", () =>
    withUpgrade(({ upgrade, checkout }) =>
      Effect.gen(function* () {
        const hold = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        checkout.hold = Option.some(hold);
        checkout.dist = { server: "server-1", client: "client-2" };
        const first = yield* upgrade.upgrade.pipe(Effect.forkChild);
        yield* Deferred.await(hold.started);

        assert.strictEqual((yield* upgrade.upgrade).outcome, "busy");
        assert.strictEqual((yield* upgrade.getState).status, "building");
        // Looking for new commits stays out of a running upgrade's way.
        checkout.remote.tracked = true;
        yield* upgrade.checkForUpdates;
        assert.deepStrictEqual(checkout.commands, ["vp build"]);

        yield* Deferred.succeed(hold.release, undefined);
        assert.strictEqual((yield* Fiber.join(first)).outcome, "applied");
      }),
    ),
  );

  it.effect("pulls new commits and installs changed dependencies before it builds", () =>
    withUpgrade(({ upgrade, checkout, window }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = (yield* upgrade.getState).sourceRoot!;
        yield* writeFile(path.join(sourceRoot, "pnpm-lock.yaml"), "lock-1");
        yield* fileSystem.makeDirectory(path.join(sourceRoot, "node_modules"));
        checkout.remote.tracked = true;
        checkout.remote.behind = 3;
        checkout.remote.lockfile = Option.some("lock-2");
        checkout.dist = { server: "server-1", client: "client-2" };

        const result = yield* upgrade.upgrade;

        assert.strictEqual(result.outcome, "applied");
        assert.deepStrictEqual(checkout.commands, [
          "git fetch origin refs/heads/main",
          "git merge",
          "vp install --frozen-lockfile",
          "vp build",
        ]);
        assert.deepStrictEqual(window.statuses, ["pulling", "installing", "building", "idle"]);
        assert.strictEqual(result.state.upstream, "origin/main");
        assert.strictEqual(result.state.behind, 0);
        assert.isNull(result.state.pullSkipped);

        // Nothing new: no pull, and the packages already match the lockfile.
        checkout.commands.length = 0;
        yield* TestClock.adjust(Duration.seconds(1));
        assert.strictEqual((yield* upgrade.upgrade).outcome, "unchanged");
        assert.deepStrictEqual(checkout.commands, ["git fetch origin refs/heads/main", "vp build"]);

        // New commits that leave the lockfile alone are pulled without an install.
        checkout.commands.length = 0;
        checkout.remote.behind = 1;
        yield* TestClock.adjust(Duration.seconds(1));
        yield* upgrade.upgrade;
        assert.deepStrictEqual(checkout.commands, [
          "git fetch origin refs/heads/main",
          "git merge",
          "vp build",
        ]);
      }),
    ),
  );

  it.effect("builds the checkout as it is when new commits cannot be pulled safely", () =>
    withUpgrade(({ upgrade, checkout }) =>
      Effect.gen(function* () {
        checkout.remote.tracked = true;
        checkout.remote.behind = 2;
        checkout.dist = { server: "server-1", client: "client-2" };

        checkout.remote.dirty = true;
        const dirty = yield* upgrade.upgrade;
        assert.strictEqual(dirty.outcome, "applied");
        assert.strictEqual(dirty.state.behind, 2);
        assert.strictEqual(
          dirty.state.pullSkipped,
          "The checkout has uncommitted changes, so new commits are not pulled.",
        );

        checkout.remote.dirty = false;
        checkout.remote.ahead = 1;
        yield* TestClock.adjust(Duration.seconds(1));
        const diverged = yield* upgrade.upgrade;
        assert.strictEqual(diverged.state.behind, 2);
        assert.strictEqual(
          diverged.state.pullSkipped,
          "The checkout has commits that origin/main lacks, so it is not pulled.",
        );

        checkout.remote.ahead = 0;
        checkout.remote.reachable = false;
        yield* TestClock.adjust(Duration.seconds(1));
        const offline = yield* upgrade.upgrade;
        assert.strictEqual(offline.outcome, "unchanged");
        assert.strictEqual(
          offline.state.pullSkipped,
          "The latest commits of origin/main could not be fetched.",
        );
        assert.isFalse(checkout.commands.includes("git merge"));

        checkout.remote.reachable = true;
        yield* TestClock.adjust(Duration.seconds(1));
        const pulled = yield* upgrade.upgrade;
        assert.isTrue(checkout.commands.includes("git merge"));
        assert.strictEqual(pulled.state.behind, 0);
        assert.isNull(pulled.state.pullSkipped);
      }),
    ),
  );

  it.effect("tries a failed install again on the next upgrade", () =>
    withUpgrade(({ upgrade, checkout, window }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceRoot = (yield* upgrade.getState).sourceRoot!;
        yield* writeFile(path.join(sourceRoot, "pnpm-lock.yaml"), "lock-1");
        yield* fileSystem.makeDirectory(path.join(sourceRoot, "node_modules"));
        checkout.remote.tracked = true;
        checkout.remote.behind = 1;
        checkout.remote.lockfile = Option.some("lock-2");
        checkout.installExitCode = 1;

        const failed = yield* upgrade.upgrade;

        assert.strictEqual(failed.outcome, "failed");
        assert.strictEqual(failed.state.status, "idle");
        assert.deepStrictEqual(failed.state.message?.split("\n"), [
          "Installing dependencies failed (exit code 1).",
          "ERR_PNPM_OUTDATED_LOCKFILE",
        ]);
        assert.isFalse(checkout.commands.includes("vp build"));
        assert.strictEqual(window.reloads, 0);

        // The commits are in the checkout now, so only the lockfile says an install is owed.
        checkout.commands.length = 0;
        checkout.installExitCode = 0;
        checkout.dist = { server: "server-1", client: "client-2" };
        assert.strictEqual((yield* upgrade.upgrade).outcome, "applied");
        assert.deepStrictEqual(checkout.commands, [
          "git fetch origin refs/heads/main",
          "vp install --frozen-lockfile",
          "vp build",
        ]);
      }),
    ),
  );

  it.effect("counts new commits without changing the checkout", () =>
    withUpgrade(({ upgrade, checkout, window }) =>
      Effect.gen(function* () {
        checkout.remote.tracked = true;
        checkout.remote.behind = 4;

        const found = yield* upgrade.checkForUpdates;

        assert.strictEqual(found.upstream, "origin/main");
        assert.strictEqual(found.behind, 4);
        assert.isNull(found.pullSkipped);
        assert.deepStrictEqual(checkout.commands, ["git fetch origin refs/heads/main"]);
        assert.deepStrictEqual(window.statuses, ["idle"]);

        // The same answer is not sent to the window again, and an unreachable remote keeps it.
        yield* upgrade.checkForUpdates;
        checkout.remote.reachable = false;
        checkout.remote.behind = 0;
        assert.strictEqual((yield* upgrade.checkForUpdates).behind, 4);
        assert.deepStrictEqual(window.statuses, ["idle"]);

        // The button says why the commits it counts will not be pulled.
        checkout.remote.reachable = true;
        checkout.remote.behind = 5;
        checkout.remote.dirty = true;
        const blocked = yield* upgrade.checkForUpdates;
        assert.strictEqual(blocked.behind, 5);
        assert.isNotNull(blocked.pullSkipped);
        assert.isFalse(checkout.commands.includes("git merge"));
      }),
    ),
  );

  it.effect("is unavailable in an app packaged without a source checkout", () =>
    withUpgrade(
      ({ upgrade }) =>
        Effect.gen(function* () {
          assert.isFalse((yield* upgrade.getState).available);
          assert.strictEqual((yield* upgrade.upgrade).outcome, "unavailable");
          assert.strictEqual((yield* upgrade.restart).outcome, "unavailable");
          assert.strictEqual((yield* upgrade.useBundled).outcome, "unavailable");
          assert.isFalse((yield* upgrade.checkForUpdates).available);
        }),
      { sourceRecorded: false },
    ),
  );
});

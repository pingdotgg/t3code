import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopLinuxUrlHandler from "./DesktopLinuxUrlHandler.ts";

interface RecordedRegistration {
  readonly directories: string[];
  readonly files: Array<{ readonly path: string; readonly content: string }>;
  readonly commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>;
  readonly copies: Array<{ readonly source: string; readonly destination: string }>;
  readonly icons: Array<{ readonly path: string; readonly bytes: ReadonlyArray<number> }>;
  readonly renames: Array<{ readonly from: string; readonly to: string }>;
  readonly links: Array<{ readonly target: string; readonly path: string }>;
}

const ICON_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const HANDLER_PATH = "/home/alice/.local/share/t2code/open-url";
const CURRENT_HANDLER = DesktopLinuxUrlHandler.renderAppImageUrlHandler({
  appImagePath: "/home/alice/Applications/T2-Code.AppImage",
  executablePath: process.execPath,
  pid: process.pid,
  t2Home: Option.none(),
});

const makeEnvironment = (path: Path.Path, overrides: Record<string, unknown> = {}) =>
  DesktopEnvironment.DesktopEnvironment.of({
    platform: "linux",
    isPackaged: true,
    isDevelopment: false,
    displayName: "T2 Code (Alpha)",
    linuxDesktopEntryName: "t2code.desktop",
    linuxWmClass: "t2code",
    linuxApplicationsDir: "/home/alice/.local/share/applications",
    desktopLauncherPath: Option.none(),
    appImagePath: Option.some("/home/alice/Applications/T2-Code.AppImage"),
    configuredT3Home: Option.none(),
    path,
    ...overrides,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

const mockProcess = (exitCode: number, stalled = false) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: stalled ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: stalled
      ? Effect.never
      : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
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

const layerHandler = (
  recorded: RecordedRegistration,
  input: {
    readonly environment?: Record<string, unknown>;
    readonly processSpawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly updateDesktopDatabaseExitCode?: number;
    readonly updateDesktopDatabaseStalled?: boolean;
    readonly updateDesktopDatabaseStarted?: Deferred.Deferred<void>;
    readonly xdgMimeExitCode?: number;
    readonly writeError?: PlatformError.PlatformError;
    readonly existingEntry?: string;
    readonly iconSource?: string;
    readonly iconWriteError?: PlatformError.PlatformError;
  } = {},
) =>
  DesktopLinuxUrlHandler.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          DesktopEnvironment.DesktopEnvironment,
          Path.Path.pipe(
            Effect.map((path) => makeEnvironment(path, input.environment)),
            Effect.provide(Path.layer),
          ),
        ),
        Layer.succeed(DesktopAssets.DesktopAssets, {
          iconPaths: Effect.succeed({
            png: Option.fromUndefinedOr(input.iconSource),
            ico: Option.none(),
            icns: Option.none(),
          }),
          resolveResourcePath: () => Effect.succeedNone,
        }),
        FileSystem.layerNoop({
          copyFile: (source, destination) =>
            Effect.sync(() => {
              recorded.copies.push({ source, destination });
            }),
          readFile: (path) =>
            path === input.iconSource
              ? Effect.succeed(ICON_BYTES)
              : Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFile",
                    pathOrDescriptor: path,
                  }),
                ),
          writeFile: (path, bytes) =>
            input.iconWriteError
              ? Effect.fail(input.iconWriteError)
              : Effect.sync(() => {
                  recorded.icons.push({ path, bytes: [...bytes] });
                }),
          readFileString: (path) =>
            Effect.succeed(
              path === HANDLER_PATH
                ? (input.existingHandler ?? CURRENT_HANDLER)
                : (input.existingEntry ?? ""),
            ),
          symlink: (target, path) =>
            Effect.sync(() => {
              recorded.links.push({ target, path });
            }),
          rename: (from, to) =>
            Effect.sync(() => {
              recorded.renames.push({ from, to });
            }),
          makeDirectory: (path) =>
            Effect.sync(() => {
              recorded.directories.push(path);
            }),
          writeFileString: (path, content) =>
            input.writeError
              ? Effect.fail(input.writeError)
              : Effect.sync(() => {
                  recorded.files.push({ path, content });
                }),
        }),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (input.processSpawner) return input.processSpawner.spawn(command);
            const childProcess = command as unknown as {
              readonly command: string;
              readonly args: ReadonlyArray<string>;
            };
            if (childProcess.command === "update-desktop-database") {
              assert.isTrue(
                recorded.files.length > 0 || input.existingEntry !== undefined,
                "the desktop entry must exist before refreshing the MIME cache",
              );
            }
            recorded.commands.push({
              command: childProcess.command,
              args: childProcess.args,
            });
            const exitCode =
              childProcess.command === "update-desktop-database"
                ? (input.updateDesktopDatabaseExitCode ?? 0)
                : (input.xdgMimeExitCode ?? 0);
            const handle = mockProcess(
              exitCode,
              childProcess.command === "update-desktop-database" &&
                input.updateDesktopDatabaseStalled === true,
            );
            return childProcess.command === "update-desktop-database" &&
              input.updateDesktopDatabaseStarted
              ? Deferred.succeed(input.updateDesktopDatabaseStarted, undefined).pipe(
                  Effect.as(handle),
                )
              : Effect.succeed(handle);
          }),
        ),
      ),
    ),
  );

const runRegister = (
  recorded: RecordedRegistration,
  input: Parameters<typeof layerHandler>[1] = {},
) =>
  Effect.gen(function* () {
    const handler = yield* DesktopLinuxUrlHandler.DesktopLinuxUrlHandler;
    yield* handler.register;
  }).pipe(Effect.provide(layerHandler(recorded, input)));

const emptyRecording = (): RecordedRegistration => ({
  directories: [],
  files: [],
  commands: [],
  copies: [],
  icons: [],
  renames: [],
  links: [],
});

describe("DesktopLinuxUrlHandler", () => {
  it("renders a scheme-handler desktop entry with freedesktop Exec quoting", () => {
    const entry = DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
      displayName: "T2 Code (Nightly)",
      execTarget: '/home/al ice/Apps/T2 "100%" $HOME\\x.AppImage',
      scheme: "t2code",
      iconPath: "/home/al ice/icons/T2\\x.png",
    });

    assert.include(entry, "[Desktop Entry]");
    assert.include(entry, "Name=T2 Code (Nightly)");
    assert.include(
      entry,
      'Exec="/home/al ice/Apps/T2 \\\\"100%%\\\\" \\\\$HOME\\\\\\\\x.AppImage" %U',
    );
    assert.include(entry, "NoDisplay=true");
    assert.notInclude(entry, "StartupWMClass=");
    assert.include(entry, "MimeType=x-scheme-handler/t2code;");
    assert.include(entry, "Icon=/home/al ice/icons/T2\\\\x.png");
  });

  it("carries structured context on registration errors", () => {
    const writeError = new DesktopLinuxUrlHandler.DesktopLinuxUrlHandlerRegistrationError({
      step: "write-desktop-entry",
      scheme: "t2code",
      desktopEntryPath: "/home/alice/.local/share/applications/t2code.desktop",
      cause: new Error("boom"),
    });
    assert.equal(
      writeError.message,
      "Failed to register the t2code:// URL handler (step: write-desktop-entry).",
    );
    assert.equal(
      writeError.desktopEntryPath,
      "/home/alice/.local/share/applications/t2code.desktop",
    );

    const exitError = new DesktopLinuxUrlHandler.DesktopLinuxUrlHandlerRegistrationError({
      step: "set-default-handler",
      scheme: "t2code",
      exitCode: 4,
    });
    assert.equal(
      exitError.message,
      "Failed to register the t2code:// URL handler (step: set-default-handler, xdg-mime exit code 4).",
    );
  });

  it.each([
    { from: "T2-Code-0.1.8-x86_64.AppImage", to: "T2-Code-x86_64.AppImage", restored: true },
    {
      from: "T2-Code-0.1.9-nightly.20261110.4449-arm64.AppImage",
      to: "T2-Code-Nightly-arm64.AppImage",
      restored: true,
    },
    { from: "T2-Code-0.1.8-x86_64.AppImage", to: "T2-Code-0.1.9-x86_64.AppImage", restored: false },
    { from: "t2code.AppImage", to: "T2-Code-x86_64.AppImage", restored: false },
    { from: "T2-Code-x86_64.AppImage", to: "T2-Code-x86_64.AppImage", restored: false },
    { from: "../T2-Code-0.1.8-x86_64.AppImage", to: "T2-Code-x86_64.AppImage", restored: false },
  ])("finds the launch path an update from $from to $to removed", ({ from, to, restored }) => {
    for (const dir of ["/home/alice/Applications", '/home/al ice/My "100%" $Apps\\x']) {
      const previous = dir + "/" + from;
      const previousEntry = DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
        displayName: "T2 Code (Beta)",
        execTarget: previous,
        scheme: "t2code",
      });
      assert.equal(
        DesktopLinuxUrlHandler.replacedVersionedAppImagePath({
          previousEntry,
          appImagePath: dir + "/" + to,
        }),
        restored ? previous : null,
      );
    }
  });

  it.effect(
    "writes the handler entry, refreshes the MIME cache, and claims the scheme default",
    () => {
      const recorded = emptyRecording();

      return Effect.gen(function* () {
        yield* runRegister(recorded);
        assert.deepEqual(recorded.directories, ["/home/alice/.local/share/applications"]);
        assert.equal(recorded.files.length, 1);
        assert.equal(
          recorded.files[0]?.path,
          "/home/alice/.local/share/applications/t2code.desktop",
        );
        assert.include(
          recorded.files[0]?.content,
          "Exec=/home/alice/Applications/T2-Code.AppImage %U",
        );
        assert.include(recorded.files[0]?.content, "MimeType=x-scheme-handler/t2code;");
        assert.deepEqual(recorded.commands, [
          {
            command: "update-desktop-database",
            args: ["/home/alice/.local/share/applications"],
          },
          {
            command: "xdg-mime",
            args: ["default", "t2code.desktop", "x-scheme-handler/t2code"],
          },
        ]);
      });
    },
  );
  it.effect("routes AppImage links through a handler that reuses the running mount", () => {
    const recorded = emptyRecording();

    return Effect.gen(function* () {
      yield* runRegister(recorded, { existingHandler: "" });

      assert.equal(recorded.files[0]?.content, CURRENT_HANDLER);
      assert.notInclude(CURRENT_HANDLER, "T2CODE_HOME");
      assert.deepEqual(recorded.renames, [{ from: recorded.files[0]?.path, to: HANDLER_PATH }]);
      assert.include(recorded.files[1]?.content, `Exec=${HANDLER_PATH} %U`);

      const refreshed = emptyRecording();
      yield* runRegister(refreshed, {
        existingHandler: CURRENT_HANDLER,
        environment: { configuredT3Home: Option.some("/home/alice/T2's $HOME") },
      });
      assert.include(
        refreshed.files[0]?.content,
        `[ -n "$T2CODE_HOME" ] || export T2CODE_HOME='/home/alice/T2'"'"'s $HOME'`,
      );
      assert.deepEqual(refreshed.renames, [{ from: refreshed.files[0]?.path, to: HANDLER_PATH }]);
    });
  });

  it.effect("falls back to the process executable outside an AppImage", () => {
    const recorded = emptyRecording();

    return Effect.gen(function* () {
      yield* runRegister(recorded, { environment: { appImagePath: Option.none() } });

      assert.include(
        recorded.files[0]?.content,
        DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
          displayName: "T2 Code (Alpha)",
          execTarget: process.execPath,
          scheme: "t2code",
          iconPath: "/home/alice/.local/share/icons/t2code.desktop.png",
        }),
      );
    });
  });

  it.effect("launches a distribution package through its configured launcher", () => {
    const recorded = emptyRecording();

    return Effect.gen(function* () {
      yield* runRegister(recorded, {
        environment: { desktopLauncherPath: Option.some("/opt/T2 Code/t2code") },
      });

      assert.include(recorded.files[0]?.content, 'Exec="/opt/T2 Code/t2code" %U');
    });
  });

  it.effect("does not rewrite the pre-ready entry while the portal can be reading it", () => {
    const recorded = emptyRecording();

    return Effect.gen(function* () {
      yield* runRegister(recorded, {
        existingEntry: DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
          displayName: "T2 Code (Alpha)",
          execTarget: "/home/alice/Applications/T2-Code.AppImage",
          scheme: "t2code",
          iconPath: "/home/alice/.local/share/icons/t2code.desktop.png",
        }),
      });

      assert.deepEqual(recorded.files, []);
      assert.deepEqual(recorded.directories, []);
      assert.deepEqual(recorded.commands, [
        {
          command: "update-desktop-database",
          args: ["/home/alice/.local/share/applications"],
        },
        {
          command: "xdg-mime",
          args: ["default", "t2code.desktop", "x-scheme-handler/t2code"],
        },
      ]);
    });
  });

  it.effect("installs a persistent icon even when the desktop entry is already current", () => {
    const recorded = emptyRecording();
    const iconPath = "/home/alice/.local/share/icons/t2code.desktop.png";
    return Effect.gen(function* () {
      yield* runRegister(recorded, {
        iconSource: "/tmp/.mount_T2/resources/icon.png",
        existingEntry: DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
          displayName: "T2 Code (Alpha)",
          execTarget: "/home/alice/Applications/T2-Code.AppImage",
          scheme: "t2code",
          iconPath,
        }),
      });
      assert.deepEqual(recorded.files, []);
      assert.deepEqual(recorded.copies, [], "icon must not be copied out of the app bundle");
      assert.deepEqual(recorded.icons, [{ path: iconPath, bytes: [...ICON_BYTES] }]);
      assert.equal(recorded.commands.at(-1)?.command, "xdg-mime");
    });
  });

  it.effect("still registers the handler when installing its icon fails", () => {
    const recorded = emptyRecording();
    return Effect.gen(function* () {
      yield* runRegister(recorded, {
        iconSource: "/tmp/.mount_T2/resources/icon.png",
        iconWriteError: PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "writeFile",
          description: "read-only icon directory",
        }),
      });
      assert.equal(recorded.files.length, 1);
      assert.deepEqual(
        recorded.commands.map(({ command }) => command),
        ["update-desktop-database", "xdg-mime"],
      );
    });
  });

  it.effect("writes the portal identity without claiming the URL scheme in development", () => {
    const nonLinux = emptyRecording();
    const unpackaged = emptyRecording();

    return Effect.gen(function* () {
      yield* runRegister(nonLinux, { environment: { platform: "darwin" } });
      yield* runRegister(unpackaged, {
        environment: {
          isPackaged: false,
          linuxDesktopEntryName: "t2code-dev.desktop",
        },
      });

      assert.deepEqual(nonLinux.files, []);
      assert.equal(
        unpackaged.files[0]?.path,
        "/home/alice/.local/share/applications/t2code-dev.desktop",
      );
      assert.deepEqual(unpackaged.commands, []);
    });
  });






  it.effect("registers a .deb install in a path with spaces so generic xdg-open finds it", () => {
    const recorded = emptyRecording();
    const execPath = process.execPath;

    return Effect.gen(function* () {
      process.execPath = "/opt/T2 Code (Beta)/t3code";
      yield* runRegister(recorded, { environment: { appImagePath: Option.none() } });

      // xdg-open's generic path takes the first Exec word without unquoting it.
      const entry = recorded.files.find(({ path }) => path.endsWith(".desktop"))?.content ?? "";
      const command = /^Exec=(\S+)/mu.exec(entry)?.[1];
      assert.match(command ?? "", /^\/[^"]*\/[^/"]+$/u);
      assert.notEqual(command, "/opt/T3");
      assert.equal(recorded.links[0]?.target, process.execPath);
      assert.deepEqual(recorded.renames, [{ from: recorded.links[0]?.path, to: command }]);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.execPath = execPath;
        }),
      ),
    );
  });

  it.effect("never fails startup when registration cannot complete", () => {
    const desktopDatabaseFailed = emptyRecording();
    const xdgMimeFailed = emptyRecording();
    const writeFailed = emptyRecording();

    return Effect.gen(function* () {
      yield* runRegister(desktopDatabaseFailed, { updateDesktopDatabaseExitCode: 1 });
      yield* runRegister(xdgMimeFailed, { xdgMimeExitCode: 1 });
      yield* runRegister(writeFailed, {
        writeError: PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "writeFileString",
          description: "read-only filesystem",
          pathOrDescriptor: "/home/alice/.local/share/applications/t2code.desktop",
        }),
      });

      assert.deepEqual(
        desktopDatabaseFailed.commands.map(({ command }) => command),
        ["update-desktop-database", "xdg-mime"],
      );
      assert.equal(xdgMimeFailed.files.length, 1);
      assert.deepEqual(writeFailed.commands, []);
    });
  });

  for (const stalledHelper of ["update-desktop-database", "xdg-mime"] as const) {
    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
      `finishes registration after a timed-out ${stalledHelper} ignores SIGTERM`,
      () =>
        Effect.gen(function* () {
          const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const nodeExecutable = yield* HostProcess.ExecutablePath;
          const recorded = emptyRecording();
          const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
          const ready = yield* Deferred.make<void>();
          const processSpawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command)) {
                return yield* Effect.die("expected a single registration command");
              }
              recorded.commands.push({ command: command.command, args: command.args.map(String) });
              if (command.command !== stalledHelper) return mockProcess(0);
              const child = yield* realSpawner.spawn(
                ChildProcess.make(
                  nodeExecutable,
                  [
                    "-e",
                    // The watchdog makes the unfixed case exit with a distinguishable code.
                    "process.on('SIGTERM', () => setTimeout(() => process.exit(99), 5000));" +
                      "process.stdout.write('ready\\n'); setInterval(() => {}, 2147483647);",
                  ],
                  { ...command.options, stdout: "pipe" },
                ),
              );
              yield* Deferred.succeed(spawned, child);
              yield* Stream.runHead(child.stdout);
              yield* Deferred.succeed(ready, undefined);
              return child;
            }),
          );
          const registration = yield* runRegister(recorded, { processSpawner }).pipe(
            Effect.forkScoped,
          );
          const child = yield* Deferred.await(spawned);
          yield* Effect.addFinalizer(() =>
            child.isRunning.pipe(
              Effect.flatMap((running) =>
                running ? child.kill({ killSignal: "SIGKILL" }) : Effect.void,
              ),
              Effect.ignore,
            ),
          );
          yield* Deferred.await(ready);
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.join(registration);

          const exit = yield* Effect.exit(child.exitCode);
          if (Exit.isFailure(exit)) {
            assert.include(Cause.pretty(exit.cause), "SIGKILL");
          } else {
            assert.fail(`${stalledHelper} exited with ${exit.value} instead of being force-killed`);
          }
          assert.deepEqual(
            recorded.commands.map(({ command }) => command),
            ["update-desktop-database", "xdg-mime"],
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }
});

interface ThemeIconRun {
  readonly root: string;
  readonly commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>;
  readonly iconCacheOptions?: Array<Record<string, unknown>>;
  readonly sourceMissing?: boolean;
  readonly iconCacheExitCode?: number;
  readonly iconCacheSpawnFails?: boolean;
  readonly iconCacheStalled?: boolean;
  readonly iconCacheStarted?: Deferred.Deferred<void>;
  // Stands in for gtk-update-icon-cache rewriting the cache on success.
  readonly onIconCacheRefresh?: Effect.Effect<void>;
}

const registerWithRealFileSystem = (run: ThemeIconRun) =>
  Effect.gen(function* () {
    const handler = yield* DesktopLinuxUrlHandler.DesktopLinuxUrlHandler;
    yield* handler.register;
  }).pipe(
    Effect.provide(
      DesktopLinuxUrlHandler.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.effect(
              DesktopEnvironment.DesktopEnvironment,
              Path.Path.pipe(
                Effect.map((path) =>
                  makeEnvironment(path, {
                    linuxApplicationsDir: path.join(run.root, "applications"),
                    linuxDesktopEntryName: "codes.t2.Desktop.desktop",
                  }),
                ),
              ),
            ),
            Layer.effect(
              DesktopAssets.DesktopAssets,
              Path.Path.pipe(
                Effect.map((path) => ({
                  iconPaths: Effect.succeed({
                    png: Option.none(),
                    ico: Option.none(),
                    icns: Option.none(),
                  }),
                  resolveResourcePath: (fileName: string) =>
                    Effect.succeed(
                      fileName === "icons/256x256.png"
                        ? Option.some(
                            path.join(
                              run.root,
                              run.sourceMissing ? "missing" : "resources",
                              fileName,
                            ),
                          )
                        : Option.none(),
                    ),
                })),
              ),
            ),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) => {
                const childProcess = command as unknown as {
                  readonly command: string;
                  readonly args: ReadonlyArray<string>;
                };
                run.commands.push({ command: childProcess.command, args: childProcess.args });
                if (childProcess.command !== "gtk-update-icon-cache") {
                  return Effect.succeed(mockProcess(0));
                }
                run.iconCacheOptions?.push(
                  (command as unknown as { readonly options: Record<string, unknown> }).options,
                );
                if (run.iconCacheSpawnFails) {
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                      description: "gtk-update-icon-cache is not installed",
                    }),
                  );
                }
                const exitCode = run.iconCacheExitCode ?? 0;
                const handle = mockProcess(exitCode, run.iconCacheStalled === true);
                const refreshed =
                  exitCode === 0 && run.onIconCacheRefresh ? run.onIconCacheRefresh : Effect.void;
                return refreshed.pipe(
                  Effect.andThen(
                    run.iconCacheStarted
                      ? Deferred.succeed(run.iconCacheStarted, undefined)
                      : Effect.void,
                  ),
                  Effect.as(handle),
                );
              }),
            ),
          ),
        ),
      ),
    ),
  );

const themeIconFixture = (source: Uint8Array) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t2-theme-icons-" });
    yield* fileSystem.makeDirectory(path.join(root, "resources", "icons"), { recursive: true });
    yield* fileSystem.writeFile(path.join(root, "resources", "icons", "256x256.png"), source);
    const hicolorDir = path.join(root, "icons", "hicolor");
    const appsDir = path.join(hicolorDir, "256x256", "apps");
    const cachePath = path.join(hicolorDir, "icon-theme.cache");
    const pastSeconds = 1_600_000_000;
    const seedCache = Effect.gen(function* () {
      yield* fileSystem.makeDirectory(appsDir, { recursive: true });
      yield* fileSystem.writeFile(cachePath, new Uint8Array([0]));
      yield* fileSystem.utimes(cachePath, pastSeconds, pastSeconds);
    });
    const rewriteCache = fileSystem
      .writeFile(cachePath, new Uint8Array([1]))
      .pipe(Effect.orDie, Effect.provideService(FileSystem.FileSystem, fileSystem));
    return { root, hicolorDir, appsDir, cachePath, pastSeconds, seedCache, rewriteCache };
  });

const iconCacheRuns = (run: ThemeIconRun) =>
  run.commands.filter(({ command }) => command === "gtk-update-icon-cache").length;

it.layer(NodeServices.layer)("DesktopLinuxUrlHandler theme icons", (it) => {
  it.effect("installs both app id spellings without creating an icon cache", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const icon = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
      const fixture = yield* themeIconFixture(icon);
      const run: ThemeIconRun = { root: fixture.root, commands: [] };

      yield* registerWithRealFileSystem(run);
      assert.deepEqual([...(yield* fileSystem.readDirectory(fixture.appsDir))].sort(), [
        "codes.t2.Desktop.png",
        "codes.t2.desktop.png",
      ]);
      for (const name of ["codes.t2.desktop", "codes.t2.Desktop"]) {
        const target = path.join(fixture.appsDir, `${name}.png`);
        assert.deepEqual([...(yield* fileSystem.readFile(target))], [...icon]);
        yield* fileSystem.utimes(target, fixture.pastSeconds, fixture.pastSeconds);
      }

      yield* registerWithRealFileSystem(run);
      for (const name of ["codes.t2.desktop", "codes.t2.Desktop"]) {
        const info = yield* fileSystem.stat(path.join(fixture.appsDir, `${name}.png`));
        assert.equal(Option.getOrThrow(info.mtime).getTime(), fixture.pastSeconds * 1000);
      }
      assert.isFalse(yield* fileSystem.exists(fixture.cachePath));
      assert.equal(iconCacheRuns(run), 0);
    }),
  );

  it.effect("replaces same-length stale icons and refreshes an existing cache once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* themeIconFixture(new Uint8Array([1, 2, 3]));
      yield* fixture.seedCache;
      const lower = path.join(fixture.appsDir, "codes.t2.desktop.png");
      const upper = path.join(fixture.appsDir, "codes.t2.Desktop.png");
      yield* fileSystem.writeFile(lower, new Uint8Array([3, 2, 1]));
      yield* fileSystem.writeFile(upper, new Uint8Array([1, 2, 3]));
      for (const target of [lower, upper]) {
        yield* fileSystem.utimes(target, fixture.pastSeconds, fixture.pastSeconds);
      }
      const run: ThemeIconRun = {
        root: fixture.root,
        commands: [],
        onIconCacheRefresh: fixture.rewriteCache,
      };

      yield* registerWithRealFileSystem(run);
      yield* registerWithRealFileSystem(run);

      assert.deepEqual([...(yield* fileSystem.readFile(lower))], [1, 2, 3]);
      const upperInfo = yield* fileSystem.stat(upper);
      assert.equal(Option.getOrThrow(upperInfo.mtime).getTime(), fixture.pastSeconds * 1000);
      assert.deepEqual(
        run.commands.filter(({ command }) => command === "gtk-update-icon-cache"),
        [{ command: "gtk-update-icon-cache", args: ["-f", "-t", fixture.hicolorDir] }],
      );
    }),
  );

  it.effect("refreshes when this launch changed an icon even if the cache looks newer", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* themeIconFixture(new Uint8Array([1, 2, 3]));
      yield* fixture.seedCache;
      const run: ThemeIconRun = {
        root: fixture.root,
        commands: [],
        onIconCacheRefresh: fixture.rewriteCache,
      };
      const future = fixture.pastSeconds + 10 * 365 * 24 * 60 * 60;
      yield* fileSystem.utimes(fixture.cachePath, future, future);

      yield* registerWithRealFileSystem(run);

      assert.isTrue(yield* fileSystem.exists(path.join(fixture.appsDir, "codes.t2.Desktop.png")));
      assert.equal(iconCacheRuns(run), 1);
    }),
  );

  it.effect("retries a failed icon cache refresh on the next launch", () =>
    Effect.gen(function* () {
      const fixture = yield* themeIconFixture(new Uint8Array([1, 2, 3]));
      yield* fixture.seedCache;
      const failing: ThemeIconRun = { root: fixture.root, commands: [], iconCacheExitCode: 1 };
      yield* registerWithRealFileSystem(failing);
      assert.equal(iconCacheRuns(failing), 1);
      assert.deepEqual(failing.commands.map(({ command }) => command).slice(1), [
        "update-desktop-database",
        "xdg-mime",
      ]);

      const recovering: ThemeIconRun = {
        root: fixture.root,
        commands: [],
        onIconCacheRefresh: fixture.rewriteCache,
      };
      yield* registerWithRealFileSystem(recovering);
      yield* registerWithRealFileSystem(recovering);
      assert.equal(iconCacheRuns(recovering), 1);
    }),
  );

  it.effect("still registers the handler when the theme icon install fails", () =>
    Effect.gen(function* () {
      const fixture = yield* themeIconFixture(new Uint8Array([1, 2, 3]));
      const missingSource: ThemeIconRun = { root: fixture.root, commands: [], sourceMissing: true };
      yield* registerWithRealFileSystem(missingSource);
      assert.deepEqual(
        missingSource.commands.map(({ command }) => command),
        ["update-desktop-database", "xdg-mime"],
      );

      yield* fixture.seedCache;
      const missingTool: ThemeIconRun = {
        root: fixture.root,
        commands: [],
        iconCacheSpawnFails: true,
      };
      yield* registerWithRealFileSystem(missingTool);
      assert.deepEqual(
        missingTool.commands.map(({ command }) => command),
        ["gtk-update-icon-cache", "update-desktop-database", "xdg-mime"],
      );
    }),
  );

  it.effect("continues to xdg-mime when the icon cache refresh stalls", () =>
    Effect.gen(function* () {
      const fixture = yield* themeIconFixture(new Uint8Array([1, 2, 3]));
      yield* fixture.seedCache;
      const started = yield* Deferred.make<void>();
      const iconCacheOptions: Array<Record<string, unknown>> = [];
      const run: ThemeIconRun = {
        root: fixture.root,
        commands: [],
        iconCacheOptions,
        iconCacheStalled: true,
        iconCacheStarted: started,
      };

      const registration = yield* registerWithRealFileSystem(run).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(registration);

      assert.deepEqual(
        run.commands.map(({ command }) => command),
        ["gtk-update-icon-cache", "update-desktop-database", "xdg-mime"],
      );
      // Without a forced kill, releasing a helper that ignores SIGTERM after
      // the timeout would still wait for it to exit.
      assert.equal(iconCacheOptions[0]?.forceKillAfter, "1 second");
    }).pipe(Effect.scoped),
  );
});

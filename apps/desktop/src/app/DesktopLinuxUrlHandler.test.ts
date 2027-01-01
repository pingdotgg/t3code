import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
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
  readonly removals: string[];
  readonly renames: Array<{ readonly from: string; readonly to: string }>;
  readonly links: Array<{ readonly target: string; readonly path: string }>;
}

const ICON_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const APP_ID_ENTRY_PATH = "/home/alice/.local/share/applications/com.t3tools.T3Code.desktop";
const URL_HANDLER_ENTRY_PATH =
  "/home/alice/.local/share/applications/com.t3tools.T3Code.UrlHandler.desktop";
const XDG_MIME_DEFAULT = {
  command: "xdg-mime",
  args: ["default", "com.t3tools.T3Code.UrlHandler.desktop", "x-scheme-handler/t3code"],
};
const HANDLER_PATH = "/home/alice/.local/share/com.t3tools.T3Code/open-url";
const CURRENT_HANDLER = DesktopLinuxUrlHandler.renderAppImageUrlHandler({
  appImagePath: "/home/alice/Applications/T3-Code.AppImage",
  executablePath: process.execPath,
  pid: process.pid,
  t3Home: Option.none(),
});

const makeEnvironment = (path: Path.Path, overrides: Record<string, unknown> = {}) =>
  DesktopEnvironment.DesktopEnvironment.of({
    platform: "linux",
    isPackaged: true,
    isDevelopment: false,
    displayName: "T3 Code (Alpha)",
    linuxDesktopEntryName: "com.t3tools.T3Code.desktop",
    linuxApplicationsDir: "/home/alice/.local/share/applications",
    linuxSystemApplicationsDirs: ["/usr/local/share/applications", "/usr/share/applications"],
    desktopLauncherPath: Option.none(),
    appImagePath: Option.some("/home/alice/Applications/T3-Code.AppImage"),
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
    readonly existingEntries?: Readonly<Record<string, string>>;
    readonly installedEntries?: ReadonlyArray<string>;
    readonly existingHandler?: string;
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
                : (input.existingEntries?.[path] ?? ""),
            ),
          exists: (path) => Effect.succeed(input.installedEntries?.includes(path) ?? false),
          remove: (path) =>
            Effect.sync(() => {
              recorded.removals.push(path);
            }),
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
                recorded.renames.some(({ to }) => to === URL_HANDLER_ENTRY_PATH) ||
                  input.existingEntries?.[URL_HANDLER_ENTRY_PATH] !== undefined,
                "the URL handler entry must exist before refreshing the MIME cache",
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
  removals: [],
  renames: [],
  links: [],
});

describe("DesktopLinuxUrlHandler", () => {
  it.each([
    { from: "T3-Code-0.1.8-x86_64.AppImage", to: "T3-Code-x86_64.AppImage", restored: true },
    { from: "T3-Code-x86_64.AppImage", to: "T3-Code-x86_64.AppImage", restored: false },
  ])("finds the launch path an update from $from to $to removed", ({ from, to, restored }) => {
    for (const dir of ["/home/alice/Applications", '/home/al ice/My "100%" $Apps\\x']) {
      const previous = dir + "/" + from;
      const previousEntry = DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
        displayName: "T3 Code (Beta)",
        execTarget: previous,
        scheme: "t3code",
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
    "writes the app-id and handler entries, refreshes the MIME cache, and claims the scheme default",
    () => {
      const recorded = emptyRecording();

      return Effect.gen(function* () {
        yield* runRegister(recorded);

        assert.deepEqual(
          recorded.renames,
          [APP_ID_ENTRY_PATH, URL_HANDLER_ENTRY_PATH].map((to) => ({
            from: `${to}.${process.pid}.tmp`,
            to,
          })),
        );
        assert.deepEqual(
          recorded.files.map(({ path }) => path),
          recorded.renames.map(({ from }) => from),
        );
        assert.include(recorded.files[1]?.content, `Exec=${HANDLER_PATH} %U`);
        // A second association would make the portal show a chooser.
        assert.notInclude(recorded.files[0]?.content, "MimeType=");
        assert.include(recorded.files[1]?.content, "MimeType=x-scheme-handler/t3code;");
        assert.deepEqual(recorded.commands, [
          {
            command: "update-desktop-database",
            args: ["/home/alice/.local/share/applications"],
          },
          XDG_MIME_DEFAULT,
        ]);
      });
    },
  );

  it.effect("routes AppImage links through a handler that reuses the running mount", () => {
    const recorded = emptyRecording();

    return Effect.gen(function* () {
      yield* runRegister(recorded, { existingHandler: "" });

      assert.equal(recorded.files[0]?.content, CURRENT_HANDLER);
      assert.notInclude(CURRENT_HANDLER, "T3CODE_HOME");
      assert.deepEqual(recorded.renames[0], { from: recorded.files[0]?.path, to: HANDLER_PATH });
      assert.include(recorded.files[1]?.content, `Exec=${HANDLER_PATH} %U`);

      const refreshed = emptyRecording();
      yield* runRegister(refreshed, {
        existingHandler: CURRENT_HANDLER,
        environment: { configuredT3Home: Option.some("/home/alice/T3's $HOME") },
      });
      assert.include(
        refreshed.files[0]?.content,
        `[ -n "$T3CODE_HOME" ] || export T3CODE_HOME='/home/alice/T3'"'"'s $HOME'`,
      );
      assert.deepEqual(refreshed.renames[0], { from: refreshed.files[0]?.path, to: HANDLER_PATH });
    });
  });

  it.effect("falls back to the process executable outside an AppImage", () => {
    const recorded = emptyRecording();

    return Effect.gen(function* () {
      yield* runRegister(recorded, { environment: { appImagePath: Option.none() } });

      assert.include(
        recorded.files[1]?.content,
        DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
          displayName: "T3 Code (Alpha)",
          execTarget: process.execPath,
          scheme: "t3code",
          iconPath: "/home/alice/.local/share/icons/com.t3tools.T3Code.desktop.png",
        }),
      );
    });
  });

  it.effect("registers a .deb install in a path with spaces so generic xdg-open finds it", () => {
    const recorded = emptyRecording();
    const execPath = process.execPath;

    return Effect.gen(function* () {
      process.execPath = "/opt/T3 Code (Beta)/t3code";
      yield* runRegister(recorded, { environment: { appImagePath: Option.none() } });

      // xdg-open's generic path takes the first Exec word without unquoting it.
      const entry = recorded.files[0]?.content ?? "";
      const command = /^Exec=(\S+)/mu.exec(entry)?.[1];
      assert.match(command ?? "", /^\/[^"]*\/[^/"]+$/u);
      assert.notEqual(command, "/opt/T3");
      assert.equal(recorded.links[0]?.target, process.execPath);
      assert.deepEqual(recorded.renames[0], { from: recorded.links[0]?.path, to: command });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.execPath = execPath;
        }),
      ),
    );
  });

  it.effect.each([
    {
      label: "a legacy generated entry",
      previous: DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
        displayName: "T3 Code (Alpha)",
        execTarget: "/usr/lib/electron/electron",
        scheme: "t3code",
      }).replace("X-T3Code-Generated=true\n", ""),
      removed: true,
    },
    {
      label: "a generated app-id entry",
      previous: DesktopLinuxUrlHandler.renderUrlHandlerDesktopEntry({
        displayName: "T3 Code (Alpha)",
        execTarget: "/usr/lib/electron/electron",
      }),
      removed: true,
    },
    {
      label: "a user's own entry",
      previous: [
        "[Desktop Entry]",
        "Type=Application",
        "Name=T3 Code",
        "Exec=t3code --ozone-platform=x11 %U",
        "MimeType=x-scheme-handler/t3code;",
        "",
      ].join("\n"),
      removed: false,
    },
  ])(
    "keeps an installed launcher visible, handles the scheme, and handles $label",
    ({ previous, removed }) => {
      const recorded = emptyRecording();

      return Effect.gen(function* () {
        // The installed launcher need not declare the scheme itself.
        yield* runRegister(recorded, {
          environment: { appImagePath: Option.none() },
          installedEntries: ["/usr/share/applications/com.t3tools.T3Code.desktop"],
          existingEntries: { [APP_ID_ENTRY_PATH]: previous },
        });

        assert.deepEqual(
          recorded.renames.map(({ to }) => to),
          [URL_HANDLER_ENTRY_PATH],
        );
        assert.deepEqual(recorded.removals, removed ? [APP_ID_ENTRY_PATH] : []);
        assert.deepEqual(recorded.commands, [
          {
            command: "update-desktop-database",
            args: ["/home/alice/.local/share/applications"],
          },
          XDG_MIME_DEFAULT,
        ]);
      });
    },
  );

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
          pathOrDescriptor: "/home/alice/.local/share/applications/com.t3tools.T3Code.desktop",
        }),
      });

      assert.deepEqual(
        desktopDatabaseFailed.commands.map(({ command }) => command),
        ["update-desktop-database", "xdg-mime"],
      );
      assert.equal(xdgMimeFailed.files.length, 2);
      assert.deepEqual(writeFailed.commands, []);
    });
  });
});

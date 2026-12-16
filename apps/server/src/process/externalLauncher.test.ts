import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { EDITORS } from "@t3tools/contracts";
import { resolveEditorCommand } from "@t3tools/shared/editor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ExternalLauncher from "./externalLauncher.ts";

// Windows drive letters break mocked POSIX PATH splitting; these tests also require /bin/sh stubs.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

interface MockSpawnResult {
  readonly spawnError?: PlatformError.PlatformError;
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stall?: boolean;
}

function makeMockDetachedHandle(input: MockSpawnResult & { readonly onUnref?: () => void } = {}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: input.stall
      ? Effect.never
      : Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    exitStatus: input.stall
      ? Effect.never
      : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0) }),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.sync(() => {
      input.onUnref?.();
      return Effect.void;
    }),
    stdin: Sink.drain,
    stdout:
      input.stdout === undefined
        ? Stream.empty
        : Stream.make(new TextEncoder().encode(input.stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const layerTest = (input: {
  readonly platform: NodeJS.Platform;
  readonly env?: Record<string, string>;
  readonly path?: Path.Path;
  readonly resolveExecutable?: (command: string) => string | undefined;
  readonly onSpawn?: (command: ChildProcess.StandardCommand) => void;
  readonly onUnref?: () => void;
  readonly spawnResult?: (command: ChildProcess.StandardCommand) => MockSpawnResult | undefined;
  readonly existingPaths?: ReadonlyArray<string>;
  readonly revealInDesktopApp?: (path: string) => boolean;
}) => {
  const layerSpawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        assert.equal(ChildProcess.isStandardCommand(command), true);
        if (!ChildProcess.isStandardCommand(command)) {
          throw new Error("Expected a standard command");
        }
        input.onSpawn?.(command);
        const result = input.spawnResult?.(command);
        if (result?.spawnError) return yield* result.spawnError;
        return makeMockDetachedHandle({
          ...(input.onUnref === undefined ? {} : { onUnref: input.onUnref }),
          ...result,
        });
      }),
    ),
  );

  return Layer.mergeAll(
    ExternalLauncher.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          layerSpawner,
          input.path ? Layer.succeed(Path.Path, input.path) : Layer.empty,
          input.revealInDesktopApp
            ? DesktopTelemetryReceiver.layerTest({
                revealItemInFolder: (path) => Effect.sync(() => input.revealInDesktopApp!(path)),
              })
            : Layer.empty,
          // Reveal fixtures name paths that do not exist on the test host.
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (fileSystem) => ({
              ...fileSystem,
              exists: (path: string) =>
                input.existingPaths?.includes(path)
                  ? Effect.succeed(true)
                  : fileSystem.exists(path),
            })),
          ).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
    Layer.succeed(HostProcess.Platform, input.platform),
    Layer.succeed(
      SpawnExecutableResolution,
      (command) => input.resolveExecutable?.(command) ?? command,
    ),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env ?? {} })),
  );
};

it.effect.each([
  { lookup: "SYSTEMROOT", env: { SYSTEMROOT: "D:\\Windows", windir: "E:\\Windows" }, drive: "D" },
])("opens the WSL browser via $lookup with the requested URL", ({ lookup, env, drive }) =>
  Effect.gen(function* () {
    const defaultPowerShell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    const mountedPowerShell =
      "/custom-mount/d/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    const executable = lookup === "PATH" ? "powershell.exe" : mountedPowerShell;
    const missing = PlatformError.systemError({
      _tag: "NotFound",
      module: "ChildProcess",
      method: "spawn",
    });
    const target = "http://localhost:3773";
    const spawned: ChildProcess.StandardCommand[] = [];
    yield* ExternalLauncher.ExternalLauncher.use((launcher) => launcher.launchBrowser(target)).pipe(
      Effect.provide(
        layerTest({
          platform: "linux",
          env: { ...env, WSL_DISTRO_NAME: "Ubuntu" },
          onSpawn: (command) => spawned.push(command),
          spawnResult: (command) => {
            if (command.command === defaultPowerShell) return { spawnError: missing };
            if (command.command !== "wslpath") return undefined;
            return lookup === "PATH"
              ? { spawnError: missing }
              : { stdout: `${mountedPowerShell}\n` };
          },
        }),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepEqual(
      spawned.map((command) => command.command),
      [defaultPowerShell, "wslpath", executable],
    );
    assert.deepEqual(spawned[1]?.args, [
      "-u",
      `${drive}:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ]);
    const encoded = String(spawned[2]?.args.at(-1));
    assert.include(Buffer.from(encoded, "base64").toString("utf16le"), `Start '${target}'`);
  }),
);

// macOS command lookup cannot search a Windows drive-letter PATH.
it.effect.skipIf(windowsHost)("opens home-relative targets using the server home directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-app-open-" });
    for (const name of ["open", "code", "idea"]) {
      yield* fs.writeFileString(path.join(bin, name), "#!/bin/sh\n");
      yield* fs.chmod(path.join(bin, name), 0o755);
    }
    const spawned: ChildProcess.StandardCommand[] = [];
    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      for (const cwd of ["~/Applications/My App.app", "/Applications/My App.app", "/tmp/a:12"]) {
        yield* launcher.launchEditor({ editor: "file-manager", cwd, position: { line: 5 } });
      }
      yield* launcher.launchEditor({ editor: "vscode", cwd: "~/notes/todo.md:3" });
      yield* launcher.launchEditor({
        editor: "idea",
        cwd: "~/notes/todo.md:3",
        projectRoot: "~/notes",
      });
    }).pipe(
      Effect.provide(
        layerTest({
          platform: "darwin",
          env: { PATH: bin },
          onSpawn: (command) => spawned.push(command),
        }),
      ),
      Effect.provideService(HostProcess.HomeDirectory, "/Users/server"),
    );
    assert.deepEqual(
      spawned.map((command) => command.args),
      [
        ["/Users/server/Applications/My App.app"],
        ["/Applications/My App.app"],
        ["/tmp/a:12"],
        ["--goto", "/Users/server/notes/todo.md:3"],
        ["/Users/server/notes", "--line", "3", "/Users/server/notes/todo.md"],
      ],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "opens the file named before a diagnostic suffix unless the literal name exists",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-app-open-" });
      yield* fs.writeFileString(path.join(bin, "open"), "#!/bin/sh\n");
      yield* fs.chmod(path.join(bin, "open"), 0o755);
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "t3-repo-" });
      yield* fs.writeFileString(path.join(repo, "main.js"), "");
      yield* fs.makeDirectory(path.join(repo, "build"));
      yield* fs.makeDirectory(path.join(repo, "build:2026"));
      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        for (const name of ["main.js:23", "build:2026"]) {
          yield* launcher.launchEditor({ editor: "file-manager", cwd: path.join(repo, name) });
        }
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "darwin",
            env: { PATH: bin },
            onSpawn: (command) => spawned.push(command),
          }),
        ),
      );
      assert.deepEqual(
        spawned.map((command) => command.args),
        [[path.join(repo, "main.js")], [path.join(repo, "build:2026")]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "launched browsers and editors do not inherit ELECTRON_RUN_AS_NODE",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      const codePath = path.join(binDir, "code");
      yield* fileSystem.writeFileString(codePath, "#!/bin/sh\n");
      yield* fileSystem.chmod(codePath, 0o755);

      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.launchBrowser("https://example.com");
        yield* launcher.launchEditor({ editor: "vscode", cwd: "/workspace" });
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env: { PATH: binDir, DISPLAY: ":0" },
            onSpawn: (command) => spawned.push(command),
          }),
        ),
        Effect.provideService(HostProcess.Environment, {
          PATH: binDir,
          DISPLAY: ":0",
          ELECTRON_RUN_AS_NODE: "1",
        }),
      );

      assert.deepEqual(
        spawned.map((command) => ({
          command: command.command,
          env: command.options.env,
          extendEnv: command.options.extendEnv,
        })),
        ["xdg-open", "code"].map((command) => ({
          command,
          env: { PATH: binDir, DISPLAY: ":0" },
          extendEnv: false,
        })),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// zsh rewrites argv[0] from an inherited ARGV0, which breaks argv[0]-dispatched tools like mise.
it.effect.skipIf(windowsHost)(
  "launched browsers and editors do not inherit the AppImage runtime env",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      const codePath = path.join(binDir, "code");
      yield* fileSystem.writeFileString(codePath, "#!/bin/sh\n");
      yield* fileSystem.chmod(codePath, 0o755);
      const appDir = "/tmp/.mount_T3-CodeAbc";

      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.launchBrowser("https://example.com");
        yield* launcher.launchEditor({ editor: "vscode", cwd: "/workspace" });
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env: { PATH: binDir, DISPLAY: ":0" },
            onSpawn: (command) => spawned.push(command),
          }),
        ),
        Effect.provideService(HostProcess.Environment, {
          PATH: `${appDir}/usr/bin:${binDir}`,
          DISPLAY: ":0",
          APPIMAGE: "/home/user/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/T3-Code.AppImage",
          OWD: "/home/user",
        }),
      );

      assert.deepEqual(
        spawned.map((command) => ({
          command: command.command,
          // The spawner leaves keys set to undefined out of the child's environment.
          env: Object.fromEntries(
            Object.entries(command.options.env ?? {}).filter(([, value]) => value !== undefined),
          ),
        })),
        ["xdg-open", "code"].map((command) => ({
          command,
          env: { PATH: binDir, DISPLAY: ":0" },
        })),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// xdg-mime falls back to `xprop -root` on desktops it does not recognize, which makes a
// compositor with on-demand Xwayland start an X server whenever a client connects.
it.effect.skipIf(windowsHost)(
  "the Linux file-manager probe gives xdg-mime no X display to connect to",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      for (const name of ["xdg-open", "xdg-mime"]) {
        const filePath = path.join(binDir, name);
        yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
        yield* fileSystem.chmod(filePath, 0o755);
      }
      const env = { PATH: binDir, DISPLAY: ":0", XDG_CURRENT_DESKTOP: "umbriel" };

      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.resolveAvailableEditors();
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env,
            onSpawn: (command) => spawned.push(command),
            spawnResult: (command) =>
              command.command === "xdg-mime"
                ? { stdout: "org.gnome.Nautilus.desktop\n" }
                : undefined,
          }),
        ),
        Effect.provideService(HostProcess.Environment, env),
      );

      for (const command of spawned.filter(({ command }) => command === "xdg-mime")) {
        const inheritsHostEnv = command.options.extendEnv !== false;
        const display = inheritsHostEnv ? env.DISPLAY : command.options.env?.DISPLAY;
        assert.isUndefined(display, "xdg-mime would reach the X server through DISPLAY");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// A project opened from T3 must not replace the editor's last active window.
it.effect.skipIf(windowsHost)(
  "opens a project folder in a new VS Code window and a file in the existing one",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      const project = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-project-" });
      for (const name of ["code", "zeditor", "idea"]) {
        const executable = path.join(binDir, name);
        yield* fileSystem.writeFileString(executable, "#!/bin/sh\n");
        yield* fileSystem.chmod(executable, 0o755);
      }
      const colonProject = path.join(project, "build:2026");
      yield* fileSystem.makeDirectory(colonProject);
      const file = `${path.join(project, "file.ts")}:3:7`;
      const exactFile = path.join(project, "a:12");
      yield* fileSystem.writeFileString(exactFile, "exact");
      yield* fileSystem.makeDirectory(`${exactFile}:1:1`);
      const positionedFile = path.join(project, "position.txt");
      yield* fileSystem.writeFileString(positionedFile, "position");
      yield* fileSystem.writeFileString(`${positionedFile}:7`, "collision");

      const spawned: ChildProcess.StandardCommand[] = [];
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.launchEditor({ editor: "vscode", cwd: project });
        yield* launcher.launchEditor({ editor: "vscode", cwd: file });
        yield* launcher.launchEditor({ editor: "vscode", cwd: colonProject });
        for (const position of [{}, { line: 5 }]) {
          yield* launcher.launchEditor({ editor: "vscode", cwd: exactFile, position });
        }

        yield* launcher.launchEditor({ editor: "zed", cwd: exactFile, position: {} });
        yield* launcher.launchEditor({
          editor: "zed",
          cwd: positionedFile,
          position: { line: 5, column: 3 },
        });
        yield* launcher.launchEditor({ editor: "zed", cwd: positionedFile, position: { line: 7 } });
        yield* launcher.launchEditor({
          editor: "vscode",
          cwd: `${project}/exponent:1e3`,
          position: { line: 5 },
        });
        yield* launcher.launchEditor({
          editor: "idea",
          cwd: exactFile,
          position: { line: 5, column: 3 },
        });
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env: { PATH: binDir, DISPLAY: ":0" },
            onSpawn: (command) => spawned.push(command),
          }),
        ),
        Effect.provideService(HostProcess.Environment, { PATH: binDir, DISPLAY: ":0" }),
      );

      assert.deepEqual(
        spawned.map((command) => command.args),
        [
          ["--new-window", project],
          ["--goto", file],
          ["--new-window", colonProject],
          [exactFile],
          [exactFile],
          [exactFile],
          [`${positionedFile}:5:3`],
          [positionedFile],
          [`${project}/exponent:1e3`],
          ["--line", "5", "--column", "2", exactFile],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Windows drive letters cannot resolve the POSIX editor stub.
it.effect.skipIf(windowsHost)(
  "a Linux editor launch without a display takes the desktop session's display from the systemd user manager",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      const codiumPath = path.join(binDir, "codium");
      yield* fileSystem.writeFileString(codiumPath, "#!/bin/sh\n");
      yield* fileSystem.chmod(codiumPath, 0o755);

      const launchEnv = (sessionManager: MockSpawnResult) =>
        Effect.gen(function* () {
          const spawned: ChildProcess.StandardCommand[] = [];
          yield* Effect.gen(function* () {
            const launcher = yield* ExternalLauncher.ExternalLauncher;
            yield* launcher.launchEditor({ editor: "vscodium", cwd: "/workspace" });
            yield* launcher.launchBrowser("https://example.com");
          }).pipe(
            Effect.provide(
              layerTest({
                platform: "linux",
                env: { PATH: binDir },
                onSpawn: (command) => spawned.push(command),
                spawnResult: (command) =>
                  command.command === "busctl" ? sessionManager : undefined,
              }),
            ),
            Effect.provideService(HostProcess.Environment, { PATH: binDir }),
          );
          // Only editors borrow the session display; a browser must not open on that screen.
          assert.deepEqual(spawned.find((command) => command.command === "xdg-open")?.options.env, {
            PATH: binDir,
          });
          return spawned.find((command) => command.command === "codium")?.options.env;
        });

      assert.deepEqual(
        yield* launchEnv({
          stdout: JSON.stringify({
            type: "as",
            data: [
              "DISPLAY=:0",
              "HOME=/home/user",
              "WAYLAND_DISPLAY=wayland-1",
              "XAUTHORITY=/home/user/auth files/cookie",
            ],
          }),
        }),
        {
          PATH: binDir,
          DISPLAY: ":0",
          WAYLAND_DISPLAY: "wayland-1",
          // Raw, not the $'...' quoting `systemctl show-environment` would print.
          XAUTHORITY: "/home/user/auth files/cookie",
        },
      );
      assert.deepEqual(yield* launchEnv({ stdout: "invalid JSON" }), { PATH: binDir });
      assert.deepEqual(yield* launchEnv({ stdout: '{"data":[42]}' }), { PATH: binDir });
      assert.deepEqual(
        yield* launchEnv({
          spawnError: PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
          }),
        }),
        { PATH: binDir },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Windows drive letters cannot resolve the POSIX xdg stubs.
it.effect.skipIf(windowsHost)(
  "a Linux server without a display offers and opens the file manager on the desktop session's display",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      for (const name of ["xdg-open", "xdg-mime"]) {
        const filePath = path.join(binDir, name);
        yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
        yield* fileSystem.chmod(filePath, 0o755);
      }

      const fileManager = (sessionEnv: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const spawned: ChildProcess.StandardCommand[] = [];
          const result = yield* Effect.gen(function* () {
            const launcher = yield* ExternalLauncher.ExternalLauncher;
            const editors = yield* launcher.resolveAvailableEditors();
            const kind = yield* launcher.resolveFileManagerRevealKind();
            const opened = yield* launcher
              .launchEditor({ editor: "file-manager", cwd: "/workspace" })
              .pipe(Effect.exit);
            return { offered: editors.includes("file-manager"), kind, opened };
          }).pipe(
            Effect.provide(
              layerTest({
                platform: "linux",
                env: { PATH: binDir },
                onSpawn: (command) => spawned.push(command),
                spawnResult: (command) =>
                  command.command === "busctl"
                    ? { stdout: JSON.stringify({ type: "as", data: sessionEnv }) }
                    : command.command === "xdg-mime"
                      ? { stdout: "org.kde.dolphin.desktop\n" }
                      : undefined,
              }),
            ),
            Effect.provideService(HostProcess.Environment, { PATH: binDir }),
          );
          const open = spawned.find((command) => command.command === "xdg-open");
          return { ...result, open: open && { args: open.args, env: open.options.env } };
        });

      const session = yield* fileManager(["DISPLAY=:0", "HOME=/home/user"]);
      assert.equal(session.offered, true);
      assert.equal(session.kind, "files");
      assert.equal(Exit.isSuccess(session.opened), true);
      assert.deepEqual(session.open, {
        args: ["/workspace"],
        env: { PATH: binDir, DISPLAY: ":0" },
      });

      // No one is logged in to a desktop, so there is no screen to open it on.
      const headless = yield* fileManager(["HOME=/home/user"]);
      assert.equal(headless.offered, false);
      assert.equal(headless.kind, undefined);
      assert.equal(Exit.isFailure(headless.opened), true);
      assert.equal(headless.open, undefined);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const wslpathSpawner = (out: string | undefined) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) {
          throw new Error("Expected a standard command");
        }
        assert.equal(command.command, "wslpath");
        return makeMockDetachedHandle(
          out === undefined ? { exitCode: 1 } : { exitCode: 0, stdout: `${out}\n` },
        );
      }),
    ),
  );

it.effect.each([
  // wslpath is mount-aware: a drive remapped in /etc/wsl.conf keeps its real letter.
  { target: "/mnt/d/project", wslpath: "E:\\project", expected: "E:\\project" },
])("resolveWslFileManagerPath resolves $target to $expected", ({ target, wslpath, expected }) =>
  Effect.gen(function* () {
    const result = yield* ExternalLauncher.resolveWslFileManagerPath(target, "Ubuntu-24.04");
    assert.equal(result, expected);
  }).pipe(Effect.provide(wslpathSpawner(wslpath))),
);

it.effect.skipIf(windowsHost)(
  "reveals a WSL file in Windows File Explorer through its UNC path",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
      for (const name of ["explorer.exe", "powershell.exe", "xdg-open"]) {
        const filePath = path.join(binDir, name);
        yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
        yield* fileSystem.chmod(filePath, 0o755);
      }

      const target = "/home/t3/workspace [draft]/author's ‘$media/clip|draft.mp4";
      let spawned: ChildProcess.StandardCommand | undefined;
      const result = yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        const kind = yield* launcher.resolveFileManagerRevealKind();
        const editors = yield* launcher.resolveAvailableEditors();
        yield* launcher.launchEditor({ editor: "file-manager", cwd: target, reveal: true });
        return { kind, editors };
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "linux",
            env: {
              PATH: binDir,
              WSL_DISTRO_NAME: "Ubuntu-24.04",
              WSL_INTEROP: "/run/WSL/1_interop",
            },
            existingPaths: [target],
            onSpawn: (command) => {
              spawned = command;
            },
          }),
        ),
      );

      assert.equal(result.kind, "file-explorer");
      assert.equal(result.editors.includes("file-manager"), true);
      assert.ok(spawned);
      assert.equal(spawned.command, "powershell.exe");
      assert.equal(spawned.options.detached, true);
      const encodedCommand = String(spawned.args[spawned.args.length - 1] ?? "");
      const decodedCommand = Buffer.from(encodedCommand, "base64").toString("utf16le");
      assert.include(decodedCommand, "'Directory', 'Folder'");
      assert.include(
        decodedCommand,
        "Invoke-Item -LiteralPath '\\\\wsl.localhost\\Ubuntu-24.04\\home\\t3\\workspace [draft]\\author''s ‘‘$media'",
      );
      assert.include(
        decodedCommand,
        "'\\\\wsl.localhost\\Ubuntu-24.04\\home\\t3\\workspace [draft]\\author''s ‘‘$media\\clip|draft.mp4'",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

for (const wsl of [false, true]) {
  it.effect.skipIf(windowsHost)(
    "selects a file over D-Bus on " + (wsl ? "WSLg without interop PowerShell" : "Linux"),
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-editors-" });
        for (const name of ["xdg-open", "xdg-mime", "gdbus", ...(wsl ? ["explorer.exe"] : [])]) {
          const filePath = path.join(binDir, name);
          yield* fileSystem.writeFileString(filePath, "#!/bin/sh\n");
          yield* fileSystem.chmod(filePath, 0o755);
        }
        const target = "/workspace/media/a 'quoted' \"clip\" #100% ? é\\name.mp4";
        const spawnedCommands: ChildProcess.StandardCommand[] = [];
        yield* Effect.gen(function* () {
          const launcher = yield* ExternalLauncher.ExternalLauncher;
          yield* launcher.launchEditor({ editor: "file-manager", cwd: target, reveal: true });
        }).pipe(
          Effect.provide(
            layerTest({
              platform: "linux",
              env: {
                PATH: binDir,
                WAYLAND_DISPLAY: "wayland-1",
                ...(wsl
                  ? { WSL_DISTRO_NAME: "Ubuntu-24.04", WSL_INTEROP: "/run/WSL/1_interop" }
                  : {}),
              },
              existingPaths: [target],
              onSpawn: (command) => spawnedCommands.push(command),
              spawnResult: (command) =>
                command.command === "xdg-mime"
                  ? { stdout: "com.thisisgm.flea.desktop\n" }
                  : undefined,
            }),
          ),
        );

        const reveal = spawnedCommands.find((command) => command.command === "gdbus");
        assert.ok(reveal);
        assert.deepEqual(reveal.args, [
          "call",
          "--session",
          "--dest",
          "org.freedesktop.FileManager1",
          "--object-path",
          "/org/freedesktop/FileManager1",
          "--method",
          "org.freedesktop.FileManager1.ShowItems",
          "[\"file:///workspace/media/a%20'quoted'%20%22clip%22%20%23100%25%20%3F%20%C3%A9%5Cname.mp4\"]",
          "",
        ]);
        assert.deepEqual(
          spawnedCommands.filter((command) => command.command !== "xdg-mime"),
          [reveal],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

// Editor discovery also probes fixed system directories (Linux bin folders, macOS /Applications);
// tests point them at a temp directory so an editor installed on the host cannot satisfy the lookup.
const withSystemBin = (path: Path.Path, systemBin: string): Path.Path => ({
  ...path,
  join: (...parts) =>
    path.join(
      ...parts.map((part) =>
        ["/Applications", "/usr/local/bin", "/usr/bin", "/snap/bin"].includes(part)
          ? systemBin
          : part,
      ),
    ),
});

it.effect.skipIf(windowsHost)("does not offer the OpenZFS zed daemon as Zed on Linux", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-zed-zfs-" });
    const binDir = path.join(home, "bin");
    const systemBin = path.join(home, "system-bin");
    yield* fs.makeDirectory(binDir, { recursive: true });
    yield* fs.makeDirectory(systemBin, { recursive: true });
    const zfsZed = path.join(binDir, "zed");
    // OpenZFS zed only takes short options: `--version` is rejected with usage on stderr.
    yield* fs.writeFileString(
      zfsZed,
      "#!/bin/sh\necho \"Invalid option '--'\" >&2\necho 'Usage: zed [OPTION]...' >&2\nexit 1\n",
    );
    yield* fs.chmod(zfsZed, 0o755);
    const editor = EDITORS.find((editor) => editor.id === "zed")!;
    const laterBin = path.join(home, "later-bin");
    const resolveOn = (platform: NodeJS.Platform) =>
      resolveEditorCommand(editor, { HOME: home, PATH: `${binDir}:${laterBin}` }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(Path.Path, withSystemBin(path, systemBin)),
      );
    assert.deepEqual(yield* resolveOn("linux"), Option.none());
    assert.deepEqual(yield* resolveOn("darwin"), Option.none());

    const zedEditor = path.join(home, ".local/bin/zed");
    yield* fs.makeDirectory(path.dirname(zedEditor), { recursive: true });
    yield* fs.writeFileString(zedEditor, "#!/bin/sh\necho 'Zed 0.200.0'\n");
    yield* fs.chmod(zedEditor, 0o755);
    assert.deepEqual(yield* resolveOn("linux"), Option.some({ command: zedEditor, baseArgs: [] }));

    yield* fs.remove(zedEditor);
    const laterZed = path.join(laterBin, "zed");
    yield* fs.makeDirectory(laterBin, { recursive: true });
    yield* fs.writeFileString(laterZed, "#!/bin/sh\necho 'Zed 0.200.0'\n");
    yield* fs.chmod(laterZed, 0o755);
    for (const platform of ["linux", "darwin"] as const) {
      assert.deepEqual(
        yield* resolveOn(platform),
        Option.some({ command: laterZed, baseArgs: [] }),
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { editor: "webstorm", installPath: "Applications/WebStorm 2026.2.app/Contents/MacOS/webstorm" },
] as const)(
  "discovers and launches $editor from a versioned macOS bundle",
  ({ editor, installPath }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-editor-versioned-" });
      const executable = path.join(home, installPath);
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "#!/bin/sh\n");
      yield* fs.chmod(executable, 0o755);

      let spawned: ChildProcess.StandardCommand | undefined;
      yield* Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        assert.include(yield* launcher.resolveAvailableEditors(), editor);
        yield* launcher.launchEditor({
          editor,
          cwd: "/workspace with spaces/file.ts:12:4",
          projectRoot: "/workspace with spaces",
        });
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "darwin",
            env: { HOME: home, PATH: path.join(home, "empty") },
            onSpawn: (command) => {
              spawned = command;
            },
          }),
        ),
      );

      assert.ok(spawned);
      assert.equal(spawned.command, executable);
      assert.deepEqual(spawned.args, [
        "/workspace with spaces",
        "--line",
        "12",
        "--column",
        "3",
        "/workspace with spaces/file.ts",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const writeKiroScripts = Effect.fn(function* (files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const file of files) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, "#!/bin/sh\n");
    yield* fs.chmod(file, 0o755);
  }
});

it.effect.skipIf(windowsHost)("opens the macOS Kiro launcher on PATH without ide", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-editor-kiro-" });
    const bin = path.join(home, "Applications/Kiro.app/Contents/Resources/app/bin");
    const [bundled, cli, router] = [path.join(bin, "kiro"), `${home}/cli/kiro`, `${home}/r/kiro`];
    // Homebrew links its kiro command to the bundle's `code` shim.
    const brew = path.join(home, "brew/kiro");
    yield* writeKiroScripts([bundled, path.join(bin, "code"), cli]);
    yield* fs.makeDirectory(path.dirname(brew));
    yield* fs.makeDirectory(path.dirname(router));
    yield* fs.symlink(path.join(bin, "code"), brew);
    const project = path.join(home, "Project With Spaces");
    yield* fs.makeDirectory(project);
    const launches = (PATH: string) => {
      const spawned: ChildProcess.StandardCommand[] = [];
      return Effect.gen(function* () {
        const launcher = yield* ExternalLauncher.ExternalLauncher;
        yield* launcher.launchEditor({ editor: "kiro", cwd: project });
        // A router installed ahead of the classified launcher after a warm lookup.
        if (PATH.startsWith(path.dirname(router))) yield* fs.copyFile(cli, router);
        yield* launcher.launchEditor({ editor: "kiro", cwd: project });
        return spawned.map(({ command, args }) => [command, args]);
      }).pipe(
        Effect.provide(
          layerTest({
            platform: "darwin",
            env: { HOME: home, PATH },
            onSpawn: (command) => void spawned.push(command),
          }),
        ),
      );
    };

    const open = ["--new-window", project];
    assert.deepEqual((yield* launches(path.join(home, "empty")))[0], [bundled, open]);
    assert.deepEqual((yield* launches(bin))[0], [bundled, open]);
    assert.deepEqual((yield* launches(path.dirname(brew)))[0], [brew, open]);
    assert.deepEqual((yield* launches(path.dirname(cli)))[0], [cli, ["ide", ...open]]);
    assert.deepEqual(yield* launches(`${path.dirname(router)}:${path.dirname(brew)}`), [
      [brew, open],
      [router, ["ide", ...open]],
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)("opens the Linux Kiro IDE launcher without ide", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-editor-kiro-" });
    const [linux, link] = ["opt/kiro/bin/kiro", "usr/bin/kiro"];
    const router = `${home}/r/kiro`;
    yield* writeKiroScripts([path.join(home, linux), router]);
    for (const app of ["opt/kiro/resources/app", "usr/bin"]) {
      yield* fs.makeDirectory(path.join(home, app), { recursive: true });
    }
    yield* fs.symlink(path.join(home, linux), path.join(home, link));
    const kiro = EDITORS.find((editor) => editor.id === "kiro")!;
    const resolve = (PATH: string) =>
      resolveEditorCommand(kiro, { HOME: home, PATH }).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.provideService(HostProcess.Platform, "linux"),
      );

    const ide = (command: string) => ({ command: path.join(home, command), baseArgs: [] });
    assert.deepEqual(yield* resolve(`${home}/usr/bin`), ide(link));
    yield* fs.makeDirectory(path.join(home, ".local/bin"), { recursive: true });
    yield* fs.makeDirectory(path.join(home, "empty"));
    yield* fs.symlink(path.join(home, linux), path.join(home, ".local/bin/kiro"));
    assert.deepEqual(yield* resolve(`${home}/empty`), ide(".local/bin/kiro"));
    assert.deepEqual(yield* resolve(`${home}/r`), { command: router, baseArgs: ["ide"] });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    platform: "darwin",
    scripts: "Library/Application Support/JetBrains/Toolbox/scripts",
    suffix: "",
  },
  { platform: "linux", scripts: ".local/share/JetBrains/Toolbox/scripts", suffix: "" },
] as const)(
  "discovers a numbered JetBrains Toolbox script on $platform",
  ({ platform, scripts, suffix }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-toolbox-numbered-" });
      const dir = path.join(home, scripts);
      yield* fs.makeDirectory(dir, { recursive: true });
      for (const name of ["idea10", "idea2"]) {
        yield* fs.writeFileString(path.join(dir, `${name}${suffix}`), "#!/bin/sh\n");
        yield* fs.chmod(path.join(dir, `${name}${suffix}`), 0o755);
      }
      const editor = EDITORS.find((editor) => editor.id === "idea")!;
      const resolved = yield* resolveEditorCommand(editor, {
        HOME: home,
        LOCALAPPDATA: home,
        PATH: path.join(home, "empty"),
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        // Keep IDEs installed on the host out of system locations such as /Applications.
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) =>
            fs.stat(file.startsWith(`${home}${path.sep}`) ? file : path.join(home, "missing")),
        }),
      );

      assert.deepEqual(
        resolved,
        Option.some({ command: path.join(dir, `idea2${suffix}`), baseArgs: [] }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

for (const { platform, installPath, onPath } of [
  { platform: "darwin", installPath: ".local/bin/agy", onPath: true },
  { platform: "linux", installPath: ".local/bin/agy", onPath: false },
] as const) {
  it.effect.skipIf(windowsHost)(
    `does not report the agy CLI as the Antigravity IDE on ${platform}`,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-cli-" });
        const executable = path.join(home, installPath);
        yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
        yield* fs.writeFileString(executable, "#!/bin/sh\n");
        yield* fs.chmod(executable, 0o755);
        const editors = yield* Effect.gen(function* () {
          const launcher = yield* ExternalLauncher.ExternalLauncher;
          return yield* launcher.resolveAvailableEditors();
        }).pipe(
          Effect.provide(
            layerTest({
              platform,
              env: {
                HOME: home,
                LOCALAPPDATA: home,
                PATH: onPath ? path.dirname(executable) : path.join(home, "empty"),
                PATHEXT: ".COM;.EXE;.BAT;.CMD",
              },
            }),
          ),
        );
        assert.notInclude(editors, "antigravity");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.effect.skipIf(windowsHost)("ignores unusable app bundles and keeps PATH launchers first", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-editor-priority-" });
    const executable = path.join(home, "Applications/Cursor.app/Contents/Resources/app/bin/code");
    const env = { HOME: home, PATH: path.join(home, "bin") };
    const discover = Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      return yield* launcher.resolveAvailableEditors();
    });
    const before = yield* discover.pipe(Effect.provide(layerTest({ platform: "darwin", env })));
    yield* fs.makeDirectory(executable, { recursive: true });
    assert.deepEqual(
      yield* discover.pipe(Effect.provide(layerTest({ platform: "darwin", env }))),
      before,
    );
    yield* fs.remove(executable, { recursive: true });
    yield* fs.writeFileString(executable, "#!/bin/sh\n");
    yield* fs.chmod(executable, 0o644);
    assert.deepEqual(
      yield* discover.pipe(Effect.provide(layerTest({ platform: "darwin", env }))),
      before,
    );
    yield* fs.chmod(executable, 0o755);
    yield* fs.makeDirectory(env.PATH);
    yield* fs.writeFileString(path.join(env.PATH, "cursor"), "#!/bin/sh\n");
    yield* fs.chmod(path.join(env.PATH, "cursor"), 0o755);
    let spawned: ChildProcess.StandardCommand | undefined;
    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* launcher.launchEditor({ editor: "cursor", cwd: "/workspace" });
    }).pipe(
      Effect.provide(
        layerTest({
          platform: "darwin",
          env: { ...env, PATH: `${env.PATH}:/usr/bin` },
          onSpawn: (command) => {
            spawned = command;
          },
        }),
      ),
    );
    assert.equal(spawned?.command, "cursor");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("memoizes editor discovery and refreshes in the background after the cache window", () =>
  Effect.gen(function* () {
    const realFs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const binDir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-editor-cache-" });
    const codePath = path.join(binDir, "code");
    yield* realFs.writeFileString(codePath, "#!/bin/sh\n");
    yield* realFs.chmod(codePath, 0o755);

    let statCalls = 0;
    const rescanned = Deferred.makeUnsafe<void>();
    let initialScanDone = false;
    const countingFs = FileSystem.FileSystem.of({
      ...realFs,
      stat: (filePath) =>
        Effect.sync(() => {
          statCalls += 1;
        }).pipe(
          Effect.andThen(initialScanDone ? Deferred.succeed(rescanned, undefined) : Effect.void),
          Effect.andThen(realFs.stat(filePath)),
        ),
    });
    const layerLauncher = ExternalLauncher.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(FileSystem.FileSystem, countingFs),
          Path.layer,
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.sync(() => makeMockDetachedHandle())),
          ),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;

      const first = yield* launcher.resolveAvailableEditors();
      assert.equal(first.includes("vscode"), true);
      const statCallsAfterFirstScan = statCalls;
      initialScanDone = true;
      assert.isAbove(statCallsAfterFirstScan, 0);

      // Past the shared command-resolution cache TTL (30s) but within the
      // discovery cache window: the memoized set is reused without any scan.
      yield* TestClock.adjust("31 seconds");
      const second = yield* launcher.resolveAvailableEditors();
      assert.deepEqual([...second], [...first]);
      assert.equal(statCalls, statCallsAfterFirstScan);

      // Past the discovery cache window the next call still answers from the
      // memoized set and rescans in the background.
      yield* TestClock.adjust("30 seconds");
      const third = yield* launcher.resolveAvailableEditors();
      assert.deepEqual([...third], [...first]);
      yield* Deferred.await(rescanned);
      assert.isAbove(statCalls, statCallsAfterFirstScan);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerLauncher,
          Layer.succeed(HostProcess.Platform, "linux"),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                PATH: binDir,
              },
            }),
          ),
          TestClock.layer(),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(windowsHost)(
  "resolves IntelliJ IDEA's idea.sh launcher on Linux PATH after Toolbox scripts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-idea-sh-" });
      const bin = path.join(home, "IntelliJ IDEA 2023.3/bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(path.join(bin, "idea.sh"), "#!/bin/sh\n");
      yield* fs.chmod(path.join(bin, "idea.sh"), 0o755);
      const env = { HOME: home, PATH: bin, DISPLAY: ":0" };
      const idea = EDITORS.find((editor) => editor.id === "idea")!;
      const resolve = () =>
        resolveEditorCommand(idea, env).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (f) => fs.stat(f.startsWith(home) ? f : path.join(home, "missing")),
          }),
        );

      assert.deepEqual(yield* resolve(), Option.some({ command: "idea.sh", baseArgs: [] }));

      // A numbered Toolbox launcher keeps opening the Toolbox install, as before.
      const toolbox = path.join(home, ".local/share/JetBrains/Toolbox/scripts");
      yield* fs.makeDirectory(toolbox, { recursive: true });
      yield* fs.writeFileString(path.join(toolbox, "idea2"), "#!/bin/sh\n");
      yield* fs.chmod(path.join(toolbox, "idea2"), 0o755);
      assert.deepEqual(
        yield* resolve(),
        Option.some({ command: path.join(toolbox, "idea2"), baseArgs: [] }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    platform: "darwin",
    install: "Applications/Devin.app/Contents/Resources/app/bin/devin-desktop",
  },
  { platform: "linux", install: ".local/bin/devin-desktop" },
] as const)("discovers and opens Devin on $platform", ({ platform, install }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-devin-editor-" });
    const executable = path.join(home, install);
    yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
    yield* fs.writeFileString(executable, "#!/bin/sh\n");
    yield* fs.chmod(executable, 0o755);
    let spawned: ChildProcess.StandardCommand | undefined;
    yield* Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      assert.include(yield* launcher.resolveAvailableEditors(), "devin");
      yield* launcher.launchEditor({ editor: "devin", cwd: "/workspace with spaces/file.ts:12:4" });
    }).pipe(
      Effect.provide(
        layerTest({
          platform,
          env: { HOME: home, PATH: "" },
          path: withSystemBin(path, path.join(home, "system-bin")),
          onSpawn: (command) => {
            spawned = command;
          },
        }),
      ),
    );
    assert.ok(spawned);
    assert.equal(spawned.command, executable);
    assert.deepEqual(spawned.args, ["--goto", "/workspace with spaces/file.ts:12:4"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

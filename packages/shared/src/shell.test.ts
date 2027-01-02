// oxlint-disable effecttsgo/node-builtin-import -- The synchronous shell probe runs real commands with isolated config files.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { DesktopHostTelemetryMessage } from "@t3tools/contracts/resourceTelemetry";
import * as Schema from "effect/Schema";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  applyShellEnvironment,
  buildEnvironmentCaptureCommand,
  pathSetupCommand,
  CommandAvailability,
  CommandResolutionCache,
  makePathDirectoryListings,
  PathDirectoryListings,
  type CommandAvailabilityChecker,
  makeWindowsPathReader,
  readWindowsRegistryPath,
  gitForWindowsBash,
  isCommandAvailable,
  listLoginShellCandidates,
  mergePathEntries,
  mergePathValues,
  npmShimExecutable,
  type PosixProbe,
  preferGitForWindowsBinary,
  readEnvironmentFromLoginShell,
  readEnvironmentFromWindowsShell,
  resolveCommandPath,
  resolveCommandPaths,
  resolveSpawnCommand,
  resolveWindowsEnvironment,
  runsGitWithoutConsole,
  SpawnExecutableResolution,
  WindowsPathRegistry,
  WindowsShellEnvironment,
  type WindowsShellEnvironmentReader,
  withPathScanIndex,
  XcodeGitLocation,
} from "./shell.ts";

const decodeDesktopHostMessage = Schema.decodeUnknownSync(DesktopHostTelemetryMessage);

const nativeProbe = vi.hoisted(() => ({
  execFile: vi.fn<typeof import("node:child_process").execFile>(),
  original: undefined as unknown as typeof import("node:child_process").execFile,
  execFileSync: vi.fn<(file: string, ...rest: Array<unknown>) => unknown>(),
  originalSync: undefined as unknown as (file: string, ...rest: Array<unknown>) => unknown,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  nativeProbe.original = original.execFile;
  nativeProbe.originalSync = original.execFileSync as typeof nativeProbe.originalSync;
  return {
    ...original,
    execFile: nativeProbe.execFile.mockImplementation(original.execFile),
    execFileSync: nativeProbe.execFileSync.mockImplementation(nativeProbe.originalSync),
  };
});

const withWindowsEnvironmentMocks = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  readEnvironment: (
    ...args: Parameters<WindowsShellEnvironmentReader>
  ) => Partial<Record<string, string>>,
  commandAvailable: CommandAvailabilityChecker,
) =>
  effect.pipe(
    Effect.provideService(WindowsShellEnvironment, (...args) =>
      Effect.sync(() => readEnvironment(...args)),
    ),
    Effect.provideService(CommandAvailability, commandAvailable),
  );

describe("readEnvironmentFromLoginShell", () => {
  effectIt.effect("extracts multiple environment variables from a login shell command", () =>
    Effect.gen(function* () {
      const probe = vi.fn<PosixProbe>(() =>
        Effect.succeed(
          [
            "__T3CODE_ENV_PATH_START__",
            "/a:/b",
            "__T3CODE_ENV_PATH_END__",
            "__T3CODE_ENV_SSH_AUTH_SOCK_START__",
            "/tmp/secretive.sock",
            "__T3CODE_ENV_SSH_AUTH_SOCK_END__",
          ].join("\n"),
        ),
      );

      expect(
        yield* readEnvironmentFromLoginShell("/bin/zsh", ["PATH", "SSH_AUTH_SOCK"], probe),
      ).toEqual({ PATH: "/a:/b", SSH_AUTH_SOCK: "/tmp/secretive.sock" });
      expect(probe).toHaveBeenCalledOnce();
      expect(probe).toHaveBeenCalledWith(
        "/bin/zsh",
        ["-ilc", expect.any(String)],
        Duration.seconds(5),
      );
    }),
  );

  effectIt.effect("captures lowercase proxy bypass variables such as no_proxy", () =>
    Effect.gen(function* () {
      const probe = vi.fn<PosixProbe>(() =>
        Effect.succeed(
          [
            "__T3CODE_ENV_NO_PROXY_START__",
            "localhost,127.0.0.1",
            "__T3CODE_ENV_NO_PROXY_END__",
            "__T3CODE_ENV_no_proxy_START__",
            "localhost,.internal.local",
            "__T3CODE_ENV_no_proxy_END__",
          ].join("\n"),
        ),
      );

      expect(
        yield* readEnvironmentFromLoginShell("/bin/bash", ["NO_PROXY", "no_proxy"], probe),
      ).toEqual({
        NO_PROXY: "localhost,127.0.0.1",
        no_proxy: "localhost,.internal.local",
      });
      expect(buildEnvironmentCaptureCommand("/bin/zsh", ["no_proxy"])).toContain(
        "__T3CODE_ENV_no_proxy_START__",
      );
      expect(() => buildEnvironmentCaptureCommand("/bin/zsh", ["no_proxy;id"])).toThrow(
        "Unsupported environment variable name",
      );
    }),
  );
});

describe("listLoginShellCandidates", () => {
  it("returns env shell, user shell, then the platform fallback without duplicates", () => {
    expect(listLoginShellCandidates("darwin", " /opt/homebrew/bin/nu ", "/bin/zsh")).toEqual([
      "/opt/homebrew/bin/nu",
      "/bin/zsh",
    ]);
  });
});

describe("mergePathEntries", () => {
  it("prefers login-shell PATH entries and keeps inherited extras", () => {
    expect(
      mergePathEntries("/opt/homebrew/bin:/usr/bin", "/Users/test/.local/bin:/usr/bin", "darwin"),
    ).toBe("/opt/homebrew/bin:/usr/bin:/Users/test/.local/bin");
    expect(mergePathEntries("/opt/bin :/opt/bin", "/opt/bin :/usr/bin", "linux")).toBe(
      "/opt/bin :/opt/bin:/usr/bin",
    );
  });
});

describe("readEnvironmentFromWindowsShell", () => {
  effectIt.effect("extracts environment variables from a PowerShell command", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >(
        () =>
          "__T3CODE_ENV_PATH_START__\nC:\\Users\\testuser\\AppData\\Roaming\\npm\n__T3CODE_ENV_PATH_END__\n",
      );

      expect(
        yield* readEnvironmentFromWindowsShell(["PATH"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        PATH: "C:\\Users\\testuser\\AppData\\Roaming\\npm",
      });
      expect(execFile).toHaveBeenCalledWith(
        "pwsh.exe",
        expect.arrayContaining(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]),
        { encoding: "utf8", timeout: 5000 },
      );
      expect(execFile.mock.calls[0]?.[1].at(-1)).toContain(
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      );
    }),
  );

  effectIt.effect("strips CRLF delimiters from captured PowerShell values", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >(
        () =>
          "__T3CODE_ENV_FNM_DIR_START__\r\nC:\\Users\\testuser\\AppData\\Roaming\\fnm\r\n__T3CODE_ENV_FNM_DIR_END__\r\n",
      );

      expect(
        yield* readEnvironmentFromWindowsShell(["FNM_DIR"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
      });
    }),
  );

  effectIt.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads a non-ASCII value from the real shell",
    () =>
      Effect.gen(function* () {
        const name = "T3CODE_TEST_NON_ASCII_PATH";
        const value = "C:\\Users\\Jürgen\\Grüße";
        vi.stubEnv(name, value);
        try {
          expect(yield* readEnvironmentFromWindowsShell([name])).toEqual({ [name]: value });
        } finally {
          vi.unstubAllEnvs();
        }
      }),
  );

  effectIt.effect("falls back to Windows PowerShell when pwsh.exe is unavailable", () =>
    Effect.gen(function* () {
      const execFile = vi.fn<
        (
          file: string,
          args: ReadonlyArray<string>,
          options: { encoding: "utf8"; timeout: number },
        ) => string
      >((file) => {
        if (file === "pwsh.exe") {
          throw new Error("spawn pwsh.exe ENOENT");
        }
        return "__T3CODE_ENV_PATH_START__\nC:\\Tools\n__T3CODE_ENV_PATH_END__\n";
      });

      expect(
        yield* readEnvironmentFromWindowsShell(["PATH"], {}, (...args) =>
          Effect.sync(() => Option.liftThrowable(execFile)(...args)),
        ),
      ).toEqual({
        PATH: "C:\\Tools",
      });
      expect(execFile).toHaveBeenNthCalledWith(1, "pwsh.exe", expect.any(Array), {
        encoding: "utf8",
        timeout: 5000,
      });
      expect(execFile).toHaveBeenNthCalledWith(2, "powershell.exe", expect.any(Array), {
        encoding: "utf8",
        timeout: 5000,
      });
    }),
  );

  const powerShellPath = "__T3CODE_ENV_PATH_START__\nC:\\PowerShell\n__T3CODE_ENV_PATH_END__\n";

  effectIt.effect(
    "expands only expandable registry entries against the inherited Windows environment",
    () =>
      Effect.gen(function* () {
        const execFile = vi.fn(() => Effect.succeedSome(powerShellPath));
        const environment = yield* readEnvironmentFromWindowsShell(["PATH"], {}, execFile).pipe(
          Effect.provideService(WindowsPathRegistry, async () => [
            { value: "C:\\Tools;%ROOT%", expand: false },
            { value: "C:\\100%;%root%\\Jürgen\\bin;%missing%", expand: true },
          ]),
          Effect.provideService(HostProcess.Environment, {
            Path: "C:\\Inherited",
            Root: "C:\\Users",
          }),
        );
        expect(environment).toEqual({
          PATH: "C:\\Inherited;C:\\Tools;%ROOT%;C:\\100%;C:\\Users\\Jürgen\\bin;%missing%",
        });
        expect(execFile).not.toHaveBeenCalled();
      }),
  );

  effectIt.effect.each([
    {
      name: "access is denied",
      read: () => Promise.reject(new Error("Access denied")),
      options: {},
    },
    { name: "the read hangs", read: () => new Promise<never>(() => {}), options: {} },
    {
      name: "the profile loads",
      read: async () => [{ value: "C:\\Registry", expand: false }],
      options: { loadProfile: true },
    },
  ])("asks PowerShell for PATH when $name", ({ read, options }) =>
    Effect.gen(function* () {
      const execFile = vi.fn(() => Effect.succeedSome(powerShellPath));
      const fiber = yield* readEnvironmentFromWindowsShell(["PATH"], options, execFile).pipe(
        Effect.provideService(WindowsPathRegistry, read),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toEqual({ PATH: "C:\\PowerShell" });
      expect(execFile).toHaveBeenCalledOnce();
    }),
  );

  effectIt.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads the same PATH as Windows PowerShell without the shell fallback",
    () =>
      Effect.gen(function* () {
        const env = yield* HostProcess.Environment;
        const registry = yield* readWindowsRegistryPath(env).pipe(
          Effect.provideService(
            WindowsPathRegistry,
            makeWindowsPathReader(() => import("koffi")),
          ),
        );
        expect(registry).toBeDefined();
        // PowerShell 7 can also insert its own home into PATH on startup.
        const shell = yield* readEnvironmentFromWindowsShell(["PATH"], {}, (file, args, options) =>
          file === "pwsh.exe"
            ? Effect.succeedNone
            : Effect.sync(() => Option.some(NodeChildProcess.execFileSync(file, args, options))),
        );
        expect(registry).toEqual(shell.PATH);
      }),
  );
});

describe("mergePathValues", () => {
  it("sanitizes and dedupes Windows entries while preserving preferred order", () => {
    expect(
      mergePathValues(
        'C:\\Users\\testuser\\AppData\\Roaming\\npm;"C:\\Program Files\\nodejs"',
        "c:\\users\\testuser\\appdata\\roaming\\npm;C:\\Windows\\System32",
        "win32",
      ),
    ).toBe(
      "C:\\Users\\testuser\\AppData\\Roaming\\npm;C:\\Program Files\\nodejs;C:\\Windows\\System32",
    );
  });
});

effectIt.layer(NodeServices.layer)("resolveCommandPath", (it) => {
  it.effect("returns the listed casing of a Windows executable found by case folding", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-listed-casing-" });
      const executable = path.join(cwd, "audit-command.cmd");
      yield* fs.writeFileString(executable, "@echo off\n");

      const resolved = yield* resolveCommandPath("audit-command", {
        env: { PATH: cwd, PATHEXT: ".CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
      );
      expect(resolved).toBe(executable);
    }),
  );

  it.effect("returns a Windows PATH match without waiting on later directory listings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const first = yield* fs.makeTempDirectoryScoped();
      const stalled = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(first, "cursor.CMD"), "");

      const resolved = yield* resolveCommandPath("cursor", {
        env: { PATH: `${first};${stalled}`, PATHEXT: ".CMD" },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (directory, options) =>
            directory === stalled ? Effect.never : fs.readDirectory(directory, options),
        }),
      );
      expect(resolved).toBe(path.join(first, "cursor.CMD"));
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(CommandResolutionCache, new Map()),
      Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
    ),
  );

  // Seconds; the tests below run their clock a minute later, past the window in which a listing is not kept.
  const AGED_MTIME = 4_102_444_800;
  const afterAgedMtime = TestClock.setTime((AGED_MTIME + 60) * 1000);

  it.effect("reuses PATH listings across lookups until a directory changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const first = yield* fs.makeTempDirectoryScoped();
      const second = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(first, "cursor.CMD"), "");
      yield* fs.writeFileString(path.join(first, "MyToolLongName.cmd"), "");
      yield* fs.writeFileString(path.join(second, "cursor.EXE"), "");
      yield* fs.utimes(first, AGED_MTIME, AGED_MTIME);
      yield* fs.utimes(second, AGED_MTIME, AGED_MTIME);
      yield* afterAgedMtime;
      const env = { PATH: `${first};${second}`, PATHEXT: ".EXE;.CMD" };
      // Windows resolves an 8.3 alias that a directory listing never names.
      const alias = path.join(first, "MYTOOL~1.CMD");
      const probed: Array<string> = [];
      const listed: Array<string> = [];
      yield* Effect.gen(function* () {
        expect(yield* resolveCommandPath("cursor", { env })).toBe(path.join(first, "cursor.CMD"));
        expect(yield* isCommandAvailable("absent", { env })).toBe(false);
        expect(yield* isCommandAvailable("also-absent", { env })).toBe(false);
        expect(yield* resolveCommandPath("MYTOOL~1", { env })).toBe(alias);
        expect(listed).toEqual([first, second]);
        yield* fs.writeFileString(path.join(second, "late.EXE"), "");
        yield* fs.utimes(second, AGED_MTIME + 30, AGED_MTIME + 30);
        expect(yield* resolveCommandPath("late", { env })).toBe(path.join(second, "late.EXE"));
        expect(listed).toEqual([first, second, second]);
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (file) => {
            if (file !== first && file !== second) probed.push(file);
            return fs.stat(file === alias ? path.join(first, "MyToolLongName.cmd") : file);
          },
          readDirectory: (directory, options) => {
            listed.push(directory);
            return fs.readDirectory(directory, options);
          },
        }),
      );
      expect(probed).toEqual([
        path.join(first, "cursor.CMD"),
        path.join(first, "MYTOOL~1.EXE"),
        path.join(first, "MYTOOL~1.exe"),
        alias,
        path.join(second, "late.EXE"),
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(CommandResolutionCache, new Map()),
      Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
    ),
  );

  it.effect("rereads a PATH listing when the directory changes during its first read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.utimes(directory, AGED_MTIME, AGED_MTIME);
      yield* afterAgedMtime;
      let installed = false;
      const resolved = yield* resolveCommandPath("cursor", {
        env: { PATH: directory, PATHEXT: ".CMD" },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (listed, options) =>
            Effect.gen(function* () {
              const names = yield* fs.readDirectory(listed, options);
              if (!installed) {
                installed = true;
                yield* fs.writeFileString(path.join(directory, "cursor.CMD"), "");
                yield* fs.utimes(directory, AGED_MTIME + 30, AGED_MTIME + 30);
              }
              return names;
            }),
        }),
      );
      expect(resolved).toBe(path.join(directory, "cursor.CMD"));
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(CommandResolutionCache, new Map()),
      Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
    ),
  );
});

effectIt.layer(NodeServices.layer)("withPathScanIndex", (it) => {
  it.effect("shares Windows PATH listings and sees a mid-scan install on the next scan", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const first = yield* fs.makeTempDirectoryScoped();
      const second = yield* fs.makeTempDirectoryScoped();
      const env = { PATH: `${first};${second}`, PATHEXT: ".EXE;.CMD" };
      const code = path.join(second, "code.CMD");
      const cursor = path.join(first, "cursor.EXE");
      yield* fs.writeFileString(code, "");

      const lookUp = Effect.forEach(["code", "zed"], (name) => resolveCommandPath(name, { env }), {
        concurrency: "unbounded",
      });
      const direct = yield* lookUp.pipe(
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
      );
      expect(direct).toEqual([code, null]);

      const listed: Array<string> = [];
      const scan = Effect.gen(function* () {
        expect(yield* lookUp).toEqual(direct);
        yield* fs.writeFileString(cursor, "");
        expect(yield* resolveCommandPath("cursor", { env })).toBeNull();
      });
      yield* withPathScanIndex(scan, env).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (directory, options) => {
            listed.push(directory);
            return fs.readDirectory(directory, options);
          },
        }),
      );
      expect(listed).toEqual([first, second]);
      expect(yield* withPathScanIndex(resolveCommandPath("cursor", { env }), env)).toBe(cursor);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(CommandResolutionCache, new Map()),
      Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
    ),
  );

  // Drive letters would split a Windows host's directories at the POSIX PATH delimiter.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finds the same commands as probing every PATH directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-path-scan-" });
        const install = Effect.fn(function* (file: string, mode: number) {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
          yield* fs.writeFileString(path.join(root, file), "");
          yield* fs.chmod(path.join(root, file), mode);
        });
        yield* install("searchable/hidden", 0o755);
        yield* install("first/shadowed", 0o644);
        yield* install("first/twice", 0o755);
        yield* install("relative/local", 0o755);
        yield* install("last/shadowed", 0o755);
        yield* install("last/twice", 0o755);
        yield* fs.makeDirectory(path.join(root, "first/folder"));
        yield* fs.symlink(path.join(root, "last/twice"), path.join(root, "first/linked"));
        const searchable = path.join(root, "searchable");
        const relative = path.relative(process.cwd(), path.join(root, "relative"));
        const env = {
          PATH: [searchable, `${root}/missing`, `${root}/first`, relative, `${root}/last`].join(
            ":",
          ),
        };
        const commands = ["hidden", "shadowed", "twice", "folder", "linked", "local", "absent"];
        const probed: Array<string> = [];
        const listed: Array<string> = [];
        const lookUp = Effect.forEach(
          commands,
          (command) =>
            Effect.all([
              resolveCommandPath(command, { env }),
              resolveCommandPaths(command, { env, until: () => false }),
            ]),
          { concurrency: "unbounded" },
        );
        const run = (scan: typeof lookUp) =>
          scan.pipe(
            Effect.provideService(CommandResolutionCache, new Map()),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              stat: (file) => {
                probed.push(file);
                return fs.stat(file);
              },
              // Search permission without read permission; root ignores the real mode.
              readDirectory: (directory, options) => {
                listed.push(directory);
                return fs.readDirectory(
                  directory === searchable ? `${searchable}/hidden` : directory,
                  options,
                );
              },
            }),
          );

        const direct = yield* run(lookUp);
        expect(direct.map(([first]) => first)).toEqual([
          path.join(searchable, "hidden"),
          path.join(root, "last/shadowed"),
          path.join(root, "first/twice"),
          null,
          path.join(root, "first/linked"),
          path.join(relative, "local"),
          null,
        ]);
        probed.length = 0;
        expect(yield* run(withPathScanIndex(lookUp, env))).toEqual(direct);
        expect(probed).not.toContain(path.join(root, "last/absent"));
        // Concurrent lookups share one read of each directory.
        expect(listed.toSorted()).toEqual([`${root}/first`, `${root}/last`, searchable]);
      }),
  );
});

describe("runsGitWithoutConsole", () => {
  const git = "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe";

  it.each([
    [["rev-parse", "--git-path", "index"], true],
    [["--git-dir", "C:\\repo\\.git", "symbolic-ref", "refs/remotes/origin/HEAD"], true],
    [["rev-parse", "HEAD"], false],
    [["config", "--get", "--edit"], false],
    [["-C", "C:\\repo", "--git-dir=.", "config", "--get-regexp", "^remote\\."], true],
    [["rev-parse", "--symbolic-full-name", "a@{upstream}", "refs/remotes/origin/HEAD"], true],
    [["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "HEAD^{tree}"], false],
    [["for-each-ref", "--format=%(refname)%00%(upstream:short)", "refs/heads/a", "refs/b"], true],
    [["for-each-ref", "--format=%(upstream:track)", "refs/heads"], false],
    [["for-each-ref", "--format=%(refname)", "--contains", "HEAD"], false],
  ])("Git for Windows %j without a console: %s", (args, expected) => {
    expect(runsGitWithoutConsole("win32", git, args)).toBe(expected);
  });

  it.each([
    ["win32", "C:\\Program Files\\Git\\cmd\\git.exe"],
    ["linux", git],
  ] as const)("keeps the console on %s for %s", (platform, executable) => {
    expect(runsGitWithoutConsole(platform, executable, ["rev-parse", "--show-toplevel"])).toBe(
      false,
    );
  });
});

describe("preferGitForWindowsBinary", () => {
  const files =
    (...paths: Array<string>) =>
    (filePath: string) =>
      paths.includes(filePath);

  it("runs the git.exe Git for Windows' launcher would start", () => {
    expect(
      preferGitForWindowsBinary(
        "C:\\Program Files\\Git\\cmd\\git.EXE",
        {},
        files(
          "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe",
          "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
        ),
      ),
    ).toBe("C:\\Program Files\\Git\\ucrt64\\bin\\git.exe");
    expect(
      preferGitForWindowsBinary(
        "D:\\PortableGit\\bin\\git.exe",
        {},
        files("D:\\PortableGit\\mingw64\\bin\\git.exe"),
      ),
    ).toBe("D:\\PortableGit\\mingw64\\bin\\git.exe");
    expect(
      preferGitForWindowsBinary(
        "C:\\Program Files\\Git\\cmd\\git.exe",
        {},
        files("C:\\Program Files\\Git\\clangarm64\\bin\\git.exe"),
      ),
    ).toBe("C:\\Program Files\\Git\\clangarm64\\bin\\git.exe");
  });
});

describe("gitForWindowsBash", () => {
  const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
  const isBash = (filePath: string) => filePath === bash;

  it.each([
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
  ])("finds Git Bash from %s", (git) => {
    expect(gitForWindowsBash(git, isBash)).toBe(bash);
  });
});

// Byte for byte what `npm install -g opencode-ai` writes as `opencode.cmd`.
const NPM_OPENCODE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*',
  "",
].join("\r\n");

describe("npmShimExecutable", () => {
  const shimPath = "C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd";
  const executable =
    "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe";
  const exists = (filePath: string) => filePath === executable;

  it("finds the executable npm's shim runs", () => {
    expect(npmShimExecutable(shimPath, () => NPM_OPENCODE_SHIM, exists)).toBe(executable);
    expect(
      npmShimExecutable(shimPath.replace(".cmd", ".CMD"), () => NPM_OPENCODE_SHIM, exists),
    ).toBe(executable);
  });

  it("keeps a shim that does more than run the executable", () => {
    const withSetting = NPM_OPENCODE_SHIM.replace(
      "SETLOCAL",
      "SETLOCAL\r\nSET OPENCODE_CONFIG=C:\\x",
    );
    expect(npmShimExecutable(shimPath, () => withSetting, exists)).toBeUndefined();
    const nodeScript = NPM_OPENCODE_SHIM.replace(
      '"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*',
      '"%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*',
    );
    expect(
      npmShimExecutable(
        shimPath,
        () => nodeScript,
        () => true,
      ),
    ).toBeUndefined();
  });
});

effectIt.layer(NodeServices.layer)("resolveSpawnCommand", (it) => {
  it.effect("preserves PATH and PATHEXT order and discovers executables after a miss", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-spawn-" });
        const fixture = NodePath.join(directory, "tool.EXE");
        yield* fs.writeFileString(fixture, "");
        const stat = yield* Effect.promise(() => NodeFS.promises.stat(fixture));
        const files = new Set<string>();
        using _stat = vi.spyOn(NodeFS.promises, "stat").mockImplementation(async (candidate) => {
          if (!files.has(String(candidate))) throw new Error("not found");
          return stat;
        });
        const lookup = resolveSpawnCommand("tool", ["status"], {
          env: { PATH: "C:\\first;C:\\later", PATHEXT: ".EXE;.CMD" },
        });
        expect((yield* lookup).command).toBe("tool");
        files.add("C:\\first\\tool.CMD");
        files.add("C:\\first\\tool.EXE");
        files.add("C:\\later\\tool.EXE");
        expect(yield* lookup).toEqual({
          command: "C:\\first\\tool.EXE",
          args: ["status"],
          shell: false,
        });
        files.delete("C:\\first\\tool.EXE");
        expect((yield* lookup).command).toBe("C:\\first\\tool.EXE");
        expect(
          yield* Effect.promise(async () =>
            SpawnExecutableResolution.defaultValue()("tool", "win32", {
              PATH: "C:\\first;C:\\later",
              PATHEXT: ".EXE;.CMD",
            }),
          ),
        ).toBe("C:\\first\\tool.CMD");
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      ),
    ),
  );

  it.effect("runs Windows executables directly without a shell", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand("node.exe", ["script.js", "hello & goodbye"], {
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      );

      expect(command).toEqual({
        command: "node.exe",
        args: ["script.js", "hello & goodbye"],
        shell: false,
      });
    }),
  );

  it.effect("runs Windows script entries through node", () =>
    Effect.gen(function* () {
      const script = "C:\\npm\\node_modules\\wrapper\\bin\\wrapper.js";
      const command = yield* resolveSpawnCommand(script, ["--version"], {
        env: { PATH: "C:\\node", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(SpawnExecutableResolution, (candidate) =>
          candidate === "node" ? "C:\\node\\node.exe" : candidate,
        ),
      );

      expect(command).toEqual({
        command: "C:\\node\\node.exe",
        args: [script, "--version"],
        shell: false,
      });
    }),
  );

  it.effect("builds one escaped cmd.exe line for Windows command shims", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand(
        "vp",
        [
          "run",
          "value & calc",
          "%PATH%",
          'quote"value',
          "C:\\dir with space\\",
          'slash\\"quote',
          "x|y<z>^",
        ],
        { env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" } },
      ).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(
          SpawnExecutableResolution,
          () => "C:\\Program Files\\npm & tools\\vp.cmd",
        ),
      );

      // No args alongside `shell: true`: Node prints DEP0190 for that pairing.
      expect(command).toEqual({
        command: [
          String.raw`^"C:\Program^ Files\npm^ ^&^ tools\vp.cmd^"`,
          String.raw`^"run^"`,
          String.raw`^"value^ ^&^ calc^"`,
          String.raw`^"^%PATH^%^"`,
          String.raw`^"quote\^"value^"`,
          String.raw`^"C:\dir^ with^ space\\^"`,
          String.raw`^"slash\\\^"quote^"`,
          String.raw`^"x^|y^<z^>^^^"`,
        ].join(" "),
        args: [],
        shell: true,
      });
    }),
  );

  it.effect("resolves against the effective environment when extending host env", () =>
    Effect.gen(function* () {
      let resolvedEnvironment: NodeJS.ProcessEnv | undefined;
      yield* resolveSpawnCommand("codex", ["app-server"], {
        env: { CODEX_HOME: "C:\\Users\\tester\\.codex" },
        extendEnv: true,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(HostProcess.Environment, {
          PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        }),
        Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) => {
          resolvedEnvironment = env;
          return "C:\\Users\\tester\\AppData\\Roaming\\npm\\codex.cmd";
        }),
      );

      expect(resolvedEnvironment).toEqual({
        PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        CODEX_HOME: "C:\\Users\\tester\\.codex",
      });
    }),
  );

  describe("macOS git", () => {
    // Files that exist, the git first on PATH, and what `xcrun --find git` prints.
    const setup = (options: {
      readonly platform?: NodeJS.Platform;
      readonly gitOnPath: string;
      readonly xcrunGit: string | undefined;
    }) => {
      const files = new Set([options.gitOnPath, ...(options.xcrunGit ? [options.xcrunGit] : [])]);
      const host = { xcrunGit: options.xcrunGit, xcrunCalls: 0 };
      const resolve = resolveSpawnCommand("git", ["status"], { env: { PATH: "/fake/bin" } }).pipe(
        Effect.map((resolved) => resolved.command),
        Effect.provideService(HostProcess.Platform, options.platform ?? "darwin"),
        Effect.provideService(SpawnExecutableResolution, (command) =>
          command === "git" ? options.gitOnPath : files.has(command) ? command : undefined,
        ),
        Effect.provideService(XcodeGitLocation, () => {
          host.xcrunCalls += 1;
          return host.xcrunGit;
        }),
      );
      return { files, host, resolve };
    };

    const XCODE_GIT = "/Applications/Xcode.app/Contents/Developer/usr/bin/git";

    it.effect("runs the git behind the xcrun shim and looks it up once", () =>
      Effect.gen(function* () {
        const { host, resolve } = setup({ gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* resolve).toBe(XCODE_GIT);
        expect(yield* resolve).toBe(XCODE_GIT);
        expect(host.xcrunCalls).toBe(1);
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );

    it.effect("keeps git when PATH has another git or the host is not macOS", () =>
      Effect.gen(function* () {
        const homebrew = setup({ gitOnPath: "/opt/homebrew/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* homebrew.resolve).toBe("git");
        expect(homebrew.host.xcrunCalls).toBe(0);

        const linux = setup({ platform: "linux", gitOnPath: "/usr/bin/git", xcrunGit: XCODE_GIT });
        expect(yield* linux.resolve).toBe("git");
      }).pipe(Effect.provideService(CommandResolutionCache, new Map())),
    );

    it.effect(
      "does not spawn a developer tools shim when no developer directory is installed",
      () =>
        Effect.gen(function* () {
          const shims: Array<string> = [];
          nativeProbe.execFileSync.mockImplementation((file) => {
            if (file.startsWith("/usr/bin/") && !file.endsWith("/xcode-select")) shims.push(file);
            throw new Error("no developer tools were found");
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() =>
              nativeProbe.execFileSync.mockImplementation(nativeProbe.originalSync),
            ),
          );

          const { command } = yield* resolveSpawnCommand("git", ["status"], {
            env: { PATH: "/usr/bin" },
          }).pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(SpawnExecutableResolution, (file) =>
              file === "git" || file === "/usr/bin/git" ? "/usr/bin/git" : undefined,
            ),
          );

          expect(shims).toEqual([]);
          expect(["git", "/usr/bin/git"]).not.toContain(command);
        }).pipe(Effect.scoped, Effect.provideService(CommandResolutionCache, new Map())),
    );
  });

  it.effect("does not fall back to a shell for unresolved Windows commands", () =>
    Effect.gen(function* () {
      const command = yield* resolveSpawnCommand("missing & calc", ["unsafe & value"], {
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
      );

      expect(command).toEqual({
        command: "missing & calc",
        args: ["unsafe & value"],
        shell: false,
      });
    }),
  );
});

effectIt.layer(NodeServices.layer)("resolveWindowsEnvironment", (it) => {
  it.effect("uses known CLI directories as a fallback without changing shell PATH priority", () =>
    Effect.gen(function* () {
      const readEnvironment = vi.fn(
        (_names: ReadonlyArray<string>, options?: { loadProfile?: boolean }) =>
          options?.loadProfile
            ? { PATH: "C:\\Profile\\Bin" }
            : { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" },
      );
      const commandAvailable = vi.fn(() => Effect.succeed(true));

      expect(
        yield* withWindowsEnvironmentMocks(
          resolveWindowsEnvironment({
            PATH: "C:\\Windows\\System32",
            APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\testuser\\AppData\\Local",
            USERPROFILE: "C:\\Users\\testuser",
          }),
          readEnvironment,
          commandAvailable,
        ),
      ).toEqual({
        PATH: [
          "C:\\Shell\\Bin",
          "C:\\Windows\\System32",
          "C:\\Users\\testuser\\AppData\\Roaming\\npm",
          "C:\\Users\\testuser\\AppData\\Local\\Programs\\nodejs",
          "C:\\Users\\testuser\\AppData\\Local\\Volta\\bin",
          "C:\\Users\\testuser\\AppData\\Local\\pnpm",
          "C:\\Users\\testuser\\.local\\bin",
          "C:\\Users\\testuser\\.bun\\bin",
          "C:\\Users\\testuser\\scoop\\shims",
        ].join(";"),
      });
      expect(readEnvironment).toHaveBeenCalledTimes(1);
      expect(readEnvironment).toHaveBeenCalledWith(["PATH"], { loadProfile: false });
      expect(commandAvailable).toHaveBeenCalledWith(
        "node",
        expect.objectContaining({ env: expect.any(Object) }),
      );
    }),
  );

  it.effect("loads the PowerShell profile when baseline env cannot resolve node", () =>
    Effect.gen(function* () {
      const readEnvironment = vi.fn(
        (_names: ReadonlyArray<string>, options?: { loadProfile?: boolean }) =>
          options?.loadProfile
            ? {
                PATH: "C:\\Profile\\Node;C:\\Windows\\System32",
                FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
                FNM_MULTISHELL_PATH: "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
              }
            : { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" },
      );
      const commandAvailable = vi.fn(() => Effect.succeed(false));

      expect(
        yield* withWindowsEnvironmentMocks(
          resolveWindowsEnvironment({
            PATH: "C:\\Windows\\System32",
            APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\testuser\\AppData\\Local",
            USERPROFILE: "C:\\Users\\testuser",
          }),
          readEnvironment,
          commandAvailable,
        ),
      ).toEqual({
        PATH: [
          "C:\\Profile\\Node",
          "C:\\Windows\\System32",
          "C:\\Shell\\Bin",
          "C:\\Users\\testuser\\AppData\\Roaming\\npm",
          "C:\\Users\\testuser\\AppData\\Local\\Programs\\nodejs",
          "C:\\Users\\testuser\\AppData\\Local\\Volta\\bin",
          "C:\\Users\\testuser\\AppData\\Local\\pnpm",
          "C:\\Users\\testuser\\.local\\bin",
          "C:\\Users\\testuser\\.bun\\bin",
          "C:\\Users\\testuser\\scoop\\shims",
        ].join(";"),
        FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
        FNM_MULTISHELL_PATH: "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
      });
      expect(readEnvironment).toHaveBeenNthCalledWith(1, ["PATH"], { loadProfile: false });
      expect(readEnvironment).toHaveBeenNthCalledWith(
        2,
        ["PATH", "FNM_DIR", "FNM_MULTISHELL_PATH"],
        {
          loadProfile: true,
        },
      );
      expect(commandAvailable).toHaveBeenCalledTimes(1);
    }),
  );
});

describe("desktop shell environment updates", () => {
  it.each(["win32", "linux"] as const)(
    "applies shell updates with %s PATH semantics",
    (platform) => {
      const message = decodeDesktopHostMessage({
        version: 1,
        type: "shellEnvironment",
        discovered: true,
        platform,
        environment: {
          PATH: "C:\\fresh",
          FNM_DIR: null,
          __MISE_DIFF: null,
          SSH_AUTH_SOCK: "/current.sock",
          NODE_OPTIONS: "--bad",
        },
      });
      expect(message.type).toBe("shellEnvironment");
      if (message.type !== "shellEnvironment") throw new Error("Expected shell environment update");
      const env: NodeJS.ProcessEnv = {
        Path: "C:\\stale",
        FNM_DIR: "stale",
        __MISE_DIFF: "stale",
        UNRELATED: "keep",
      };
      applyShellEnvironment(env, message.environment, platform);
      expect(env).toEqual({
        PATH: "C:\\fresh",
        ...(platform === "win32" ? {} : { Path: "C:\\stale" }),
        SSH_AUTH_SOCK: "/current.sock",
        UNRELATED: "keep",
      });
      env.Path = "C:\\stale";
      env.path = "C:\\other";
      applyShellEnvironment(env, { PATH: null, SSH_AUTH_SOCK: null }, platform);
      expect(env).toEqual({
        ...(platform === "win32" ? {} : { Path: "C:\\stale", path: "C:\\other" }),
        UNRELATED: "keep",
      });
    },
  );

  it("propagates NO_PROXY and no_proxy on POSIX and merges case-insensitively on Windows", () => {
    const posixEnv: NodeJS.ProcessEnv = { UNRELATED: "keep" };
    const posixMessage = decodeDesktopHostMessage({
      version: 1,
      type: "shellEnvironment",
      discovered: true,
      platform: "linux",
      environment: {
        NO_PROXY: "localhost,127.0.0.1",
        no_proxy: "localhost,.corp.local",
      },
    });
    if (posixMessage.type !== "shellEnvironment") throw new Error("Expected shell environment");
    applyShellEnvironment(posixEnv, posixMessage.environment, "linux");
    expect(posixEnv).toEqual({
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: "localhost,.corp.local",
      UNRELATED: "keep",
    });
    applyShellEnvironment(posixEnv, { NO_PROXY: null, no_proxy: "localhost" }, "linux");
    expect(posixEnv).toEqual({
      no_proxy: "localhost",
      UNRELATED: "keep",
    });

    const windowsEnv: NodeJS.ProcessEnv = { No_Proxy: "stale", UNRELATED: "keep" };
    applyShellEnvironment(windowsEnv, { NO_PROXY: "localhost,127.0.0.1", no_proxy: null }, "win32");
    expect(windowsEnv).toEqual({
      NO_PROXY: "localhost,127.0.0.1",
      UNRELATED: "keep",
    });
    applyShellEnvironment(windowsEnv, { NO_PROXY: null, no_proxy: null }, "win32");
    expect(windowsEnv).toEqual({ UNRELATED: "keep" });
  });
});

describe("pathSetupCommand", () => {
  // Undefined where a pasted line could break things: Windows (it would flatten %VAR% entries in
  // the registry PATH), macOS bash (several startup files), other shells, and unsafe paths.
  it.each([
    [
      "/home/theo/.local/bin",
      "/bin/bash",
      "linux",
      `printf '\\n%s\\n' 'export PATH="$PATH:/home/theo/.local/bin"' >> ~/.bashrc`,
    ],
    [
      "/Users/theo/.local/bin",
      "/usr/bin/fish",
      "linux",
      `mkdir -p ~/.config/fish && printf '\\n%s\\n' 'fish_add_path --append --path $HOME/.local/bin' >> ~/.config/fish/config.fish`,
    ],
    [
      "/opt/t3/bin",
      "/bin/zsh",
      "linux",
      `printf '\\n%s\\n' 'export PATH="$PATH:/opt/t3/bin"' >> ~/.zshrc`,
    ],
    ["C:\\Users\\theo\\.local\\bin", "pwsh", "win32", undefined],
    ["/Users/theo/it's here", "/bin/zsh", "darwin", undefined],
  ] as const)("%s with %s on %s", (directory, shell, platform, expected) => {
    expect(pathSetupCommand({ directory, home: "/Users/theo", shell, platform })).toBe(expected);
  });
});

// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO, and reads spy on native realpath.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import * as NodePath from "@effect/platform-node/NodePath";
import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import * as ServerConfig from "../config.ts";
import { makeFakeWslHost } from "../testUtils/fakeWsl.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as Exchange from "./fileExchange.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { vi } from "vite-plus/test";

const nativeExchange =
  HostProcess.Platform.defaultValue() === "darwin" ||
  (HostProcess.Platform.defaultValue() === "linux" &&
    HostProcess.LinuxLibc.defaultValue() === "gnu");

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return {
    ...actual,
    realpath: vi.fn(actual.realpath),
    open: vi.fn(actual.open),
    link: vi.fn(actual.link),
  };
});

const interceptFile = Effect.fn("interceptFile")(function* (
  target: string | readonly string[],
  options: {
    maxLength?: number;
    maxWriteLength?: number;
    onEnd?: () => Promise<void>;
    beforeFirstWrite?: (open: typeof NodeFSP.open) => Promise<void>;
    afterFirstWrite?: () => Promise<void>;
  },
) {
  const native = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
  const paths = typeof target === "string" ? [target] : target;
  const open = vi.mocked(NodeFSP.open).mockImplementation(async (path, flags, mode) => {
    const handle = await native.open(path, flags, mode);
    if (typeof path === "string" && paths.includes(path)) {
      if (
        options.maxWriteLength !== undefined ||
        options.beforeFirstWrite ||
        options.afterFirstWrite
      ) {
        const write = handle.write.bind(handle);
        Object.defineProperty(handle, "write", {
          value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
            const count = Math.min(length, options.maxWriteLength ?? length);
            if (position === 0) await options.beforeFirstWrite?.(native.open);
            const result = await write(buffer, offset, count, position);
            if (position === 0) await options.afterFirstWrite?.();
            return result;
          },
        });
      }
      const read = handle.read.bind(handle);
      Object.defineProperty(handle, "read", {
        value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
          const count = Math.min(length, options.maxLength ?? length);
          const result = await read(buffer, offset, count, position);
          if (!result.bytesRead) await options.onEnd?.();
          return result;
        },
      });
    }
    return handle;
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => open.mockImplementation(native.open)));
});

const whitespaceFilePaths =
  HostProcess.Platform.defaultValue() === "win32"
    ? [" report.txt"]
    : [" report.txt", "report.txt ", "\treport.txt\t", " "];

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
      ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
      : Effect.void,
});

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(layerProject),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformCrypto.layer)),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

const makeWslHost = Effect.gen(function* () {
  const { mountRoot, underWsl } = yield* makeFakeWslHost;
  const service = yield* underWsl(
    WorkspaceFileSystem.make.pipe(Effect.provide(layerKnownWorkspacesTest)),
  );
  return { mountRoot, service, underWsl };
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("getMetadata", () => {
    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    it.effect("detects an extensionless script and image without returning their contents", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const script = "#!/usr/bin/env python3\nprint('hello')\n";
        yield* writeTextFile(cwd, "run", script);
        const nodeScript =
          "#!/opt/python-tools/bin/node --conditions=python\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-node", nodeScript);
        const envNodeScript =
          "#!/usr/bin/env -S LABEL='python script' node --conditions=python\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-node", envNodeScript);
        const envSplitStringScript = "#!/usr/bin/env --split-string=node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-split-string", envSplitStringScript);
        const envUnsetScript = "#!/usr/bin/env -u FOO node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-unset", envUnsetScript);
        const envGroupedUnsetScript =
          "#!/usr/bin/env -S -iu PYTHONPATH node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-grouped-unset", envGroupedUnsetScript);
        const envArgv0Script = "#!/usr/bin/env -a myapp node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-argv0", envArgv0Script);
        const envLongArgv0Script = "#!/usr/bin/env --argv0 myapp node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-long-argv0", envLongArgv0Script);
        const image = path.join(cwd, "image");
        yield* fs.writeFile(
          image,
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        );
        const archive = path.join(cwd, "archive");
        const emptyZip = new Uint8Array(22);
        emptyZip.set([0x50, 0x4b, 0x05, 0x06]);
        yield* fs.writeFile(archive, emptyZip);
        expect(
          (yield* service.getMetadata({
            paths: [
              path.join(cwd, "run"),
              path.join(cwd, "run-node"),
              path.join(cwd, "run-env-node"),
              path.join(cwd, "run-env-split-string"),
              path.join(cwd, "run-env-unset"),
              path.join(cwd, "run-env-grouped-unset"),
              path.join(cwd, "run-env-argv0"),
              path.join(cwd, "run-env-long-argv0"),
              image,
              archive,
            ],
          })).entries,
        ).toEqual([
          { kind: "file", byteLength: script.length, mimeType: "text/x-python" },
          { kind: "file", byteLength: nodeScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envNodeScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envSplitStringScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envUnsetScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envGroupedUnsetScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envArgv0Script.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envLongArgv0Script.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: 8, mimeType: "image/png" },
          { kind: "file", byteLength: 22, mimeType: "application/zip" },
        ]);
      }),
    );

    // A file chip for `file://attacker.test/s/a.ts` in an agent's message sent
    // the Windows user's NTLM credentials to attacker.test as it rendered.
    it.effect("never stats a network path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const service = yield* WorkspaceFileSystem.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              stat: (requestedPath) => {
                statted.push(requestedPath);
                return fs.stat(requestedPath);
              },
            }),
          ),
          Effect.provide(layerKnownWorkspacesTest),
        );
        const paths = [
          "\\\\attacker.test\\s\\a.ts",
          "//attacker.test/s/a.ts",
          "/\\attacker.test\\s",
        ];
        expect((yield* service.getMetadata({ paths })).entries).toEqual([null, null, null]);
        expect(statted).toEqual([]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reports a Windows drive path under WSL as the file it maps to",
      () =>
        Effect.gen(function* () {
          const { mountRoot, service, underWsl } = yield* makeWslHost;
          yield* writeTextFile(mountRoot, "c/Users/me/Documents/notes.md", "# Notes\n");

          const { entries } = yield* underWsl(
            service.getMetadata({
              paths: [
                "C:\\Users\\me\\Documents\\notes.md",
                "C:/Users/me/Documents/notes.md",
                "C:/Users/me/Documents/notes\u0000.md",
              ],
            }),
          );

          expect(entries).toEqual([
            { kind: "file", byteLength: 8 },
            { kind: "file", byteLength: 8 },
            null,
          ]);
        }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
          supportsConditionalWrite: true,
          supportsFileExchange: nativeExchange,
          supportsCreateOnly: true,
        });

        const bomContents = "\uFEFFexport const answer = 42;\n";
        yield* writeTextFile(cwd, "bom.ts", bomContents);
        const bomRead = yield* workspaceFileSystem.readFile({ cwd, relativePath: "bom.ts" });
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "bom.ts",
          contents: bomRead.contents.replace("42", "43"),
        });
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* fs.readFile(`${cwd}/bom.ts`);
        expect([...saved]).toEqual([...new TextEncoder().encode(bomContents.replace("42", "43"))]);

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(relativePath);
        }
      }),
    );

    it.effect("reports an optional file as absent when the workspace root was removed", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = path.join(yield* makeTempDir, "removed-worktree");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "t3.json",
          allowMissing: true,
        });
        expect(result).toEqual({
          relativePath: "t3.json",
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        });

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "t3.json" })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ operation: "realpath-workspace-root" });
      }),
    );

    it.effect("finishes short reads before decoding UTF-8 text", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const contents = "A café 🐈\n";
        yield* writeTextFile(cwd, "short.txt", contents);
        const target = yield* fs.realPath(`${cwd}/short.txt`);
        yield* interceptFile(target, { maxLength: 2 });
        expect(yield* files.readFile({ cwd, relativePath: "short.txt" })).toEqual({
          relativePath: "short.txt",
          contents,
          byteLength: Buffer.byteLength(contents),
          truncated: false,
          supportsConditionalWrite: true,
          supportsFileExchange: nativeExchange,
          supportsCreateOnly: true,
        });
      }),
    );

    it.effect("rejects binary bytes delivered after an initial short read", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "short.txt", "ab\0cd");
        const target = yield* fs.realPath(`${cwd}/short.txt`);
        yield* interceptFile(target, { maxLength: 2 });
        const error = yield* files.readFile({ cwd, relativePath: "short.txt" }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
      }),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
        });

        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(outsideDir, relativePath, "whitespace file");
          const requestedPath = path.join(outsideDir, relativePath);
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: requestedPath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(requestedPath);
        }
      }),
    );

    it.effect("reads files whose native realpath fails, as on rclone WinFsp drives", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "# Notes\n");
        yield* writeTextFile(outsideDir, "report.md", "# Report\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const realpath = vi
          .mocked(NodeFSP.realpath)
          .mockClear()
          .mockRejectedValue(
            Object.assign(new Error("UNKNOWN: unknown error, realpath"), { code: "UNKNOWN" }),
          );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => realpath.mockImplementation(native.realpath)),
        );

        const relative = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        const absolute = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: path.join(outsideDir, "report.md"),
        });

        expect(relative.contents).toBe("# Notes\n");
        expect(absolute.contents).toBe("# Report\n");
        expect(realpath).toHaveBeenCalled();
      }),
    );

    it.effect.each(["~/.claude/CLAUDE.md", "~\\.claude/CLAUDE.md"])(
      "reads %s from the server home outside the workspace",
      (relativePath) =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const home = yield* makeTempDir;
          yield* writeTextFile(home, ".claude/CLAUDE.md", "# Notes\n");
          yield* writeTextFile(cwd, "~/.claude/CLAUDE.md", "Workspace decoy\n");

          const result = yield* workspaceFileSystem
            .readFile({ cwd, relativePath })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

          expect(result).toEqual({
            relativePath,
            contents: "# Notes\n",
            byteLength: 8,
            truncated: false,
          });
        }),
    );

    it.effect("does not read server state files", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(config.secretsDir, "example.bin", "example\n");
        yield* writeTextFile(config.stateDir, "statev2.sqlite", "example\n");

        for (const input of [
          { cwd, relativePath: path.join(config.secretsDir, "example.bin") },
          { cwd: config.stateDir, relativePath: "statev2.sqlite" },
        ]) {
          const error = yield* workspaceFileSystem.readFile(input).pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }
        const saveError = yield* workspaceFileSystem
          .writeFile({
            cwd: config.stateDir,
            relativePath: "statev2.sqlite",
            contents: "edited",
            expectedContentSha256: NodeCrypto.hash("sha256", "example\n"),
          })
          .pipe(Effect.flip);
        expect(saveError).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        for (const [cwd, relativePath] of [
          [config.stateDir, "copy.sqlite"],
          [config.secretsDir, "copy"],
        ] as const) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath, create: { contents: "draft" } })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }
        const metadata = yield* workspaceFileSystem.getMetadata({
          paths: [
            path.join(config.secretsDir, "example.bin"),
            path.join(config.stateDir, "statev2.sqlite"),
            config.stateDir,
          ],
        });
        expect(metadata.entries).toEqual([null, null, { kind: "directory" }]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "rejects a FIFO without blocking on open",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const fifoPath = path.join(outsideDir, "pipe");
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                NodeChildProcess.execFile("mkfifo", [fifoPath], (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: fifoPath })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
          expect((yield* workspaceFileSystem.getMetadata({ paths: [fifoPath] })).entries).toEqual([
            { kind: "other" },
          ]);
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Windows drive path under WSL from where wslpath mounts it",
      () =>
        Effect.gen(function* () {
          const { mountRoot, service, underWsl } = yield* makeWslHost;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(mountRoot, "c/Users/me/Documents/notes.md", "# Notes\n");

          for (const relativePath of [
            "C:\\Users\\me\\Documents\\notes.md",
            "C:/Users/me/Documents/notes.md",
          ]) {
            const result = yield* underWsl(service.readFile({ cwd, relativePath }));
            expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
          }
        }),
    );

    // Agents on Windows copy paths from Git Bash, which prints `C:\x` as `/c/x`.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Git Bash drive path on Windows",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const filePath = path.join(yield* fs.realPath(yield* makeTempDir), "notes.md");
          yield* fs.writeFileString(filePath, "# Notes\n");
          const gitBashPath = `/${filePath[0]!.toLowerCase()}${filePath.slice(2).replaceAll("\\", "/")}`;

          expect((yield* service.getMetadata({ paths: [gitBashPath] })).entries).toEqual([
            { kind: "file", byteLength: 8 },
          ]);
          const result = yield* service.readFile({ cwd, relativePath: gitBashPath });
          expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
        }),
    );

    it.effect("refuses a network path outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;

        const error = yield* workspaceFileSystem
          .readFile({ cwd: "//nas.test/share/project", relativePath: "//attacker.test/s/a.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    // This resolves inside the project, but Windows reads `\\?\` paths as
    // written, so realpath on the raw string signed in to attacker.test.
    it.effect("reads the network path it checked", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(Layer.merge(layerKnownWorkspacesTest, NodePath.layerWin32)),
        );
        // Rejects without touching the filesystem, so a Windows runner never looks the share up.
        const realpath = vi
          .mocked(NodeFSP.realpath)
          .mockClear()
          .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

        yield* workspaceFileSystem
          .readFile({
            cwd: "\\\\?\\UNC\\nas.test\\share\\project",
            relativePath: "\\\\?\\UNC\\attacker.test\\s\\..\\..\\nas.test\\share\\project\\a.md",
          })
          .pipe(Effect.exit);

        expect(realpath.mock.calls.map(([target]) => target)).toEqual([
          "\\\\?\\UNC\\nas.test\\share\\project\\a.md",
        ]);
      }),
    );

    // Resolving `..` before realpath would read beside the link instead of its target.
    // Windows collapses `..` before the filesystem sees a path, so it has no such reads.
    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "reads `..` after a link from the link's target",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir;
          yield* writeTextFile(root, "target/parent.md", "beside the target\n");
          yield* writeTextFile(root, "parent.md", "beside the link\n");
          yield* fs.makeDirectory(path.join(root, "target", "child"));
          yield* fs.symlink(path.join(root, "target", "child"), path.join(root, "link"));

          const result = yield* workspaceFileSystem.readFile({
            cwd: root,
            relativePath: `${root}/link/../parent.md`,
          });

          expect(result.contents).toBe("beside the target\n");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "reads through symlinks that resolve outside the workspace root as read-only",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "specs/design.md", "outside\n");
          yield* writeTextFile(cwd, "inside.md", "inside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "_files"));

          const result = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/specs/design.md",
          });
          expect(result).toMatchObject({
            relativePath: "_files/specs/design.md",
            contents: "outside\n",
            readOnly: true,
          });
          expect(result.supportsConditionalWrite).toBeUndefined();

          const inside = yield* workspaceFileSystem.readFile({ cwd, relativePath: "inside.md" });
          expect(inside.readOnly).toBeUndefined();

          const missing = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/missing/t3.json",
            allowMissing: true,
          });
          expect(missing.exists).toBe(false);
        }),
    );

    it.effect("drops a multibyte character split by the read limit", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const limit = 1024 * 1024;
        const euro = new TextEncoder().encode("€");
        const bytes = new Uint8Array(limit - 1 + euro.length).fill(0x61);
        bytes.set(euro, limit - 1);
        yield* fileSystem.writeFile(path.join(cwd, "large.txt"), bytes);

        const result = yield* workspaceFileSystem.readFile({ cwd, relativePath: "large.txt" });

        expect(result.truncated).toBe(true);
        expect(result.supportsConditionalWrite).toBeUndefined();
        expect(result.byteLength).toBe(bytes.length);
        expect(result.contents).toBe("a".repeat(limit - 1));
      }),
    );

    it.effect.each([
      { name: "a NUL byte", bytes: [0x61, 0, 0x62] },
      { name: "invalid UTF-8", bytes: [0x63, 0x61, 0x66, 0xe9] },
    ])("rejects files with $name without leaking their contents", ({ bytes }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from(bytes));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);
      }),
    );

    it.effect("only offers complete invalid UTF-8 from writable workspace paths", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const unknown = yield* fs.makeTempDirectoryScoped({ prefix: UNKNOWN_WORKSPACE_PREFIX });
        const invalid = Buffer.from([0xff]);
        yield* fs.writeFile(`${cwd}/file`, invalid);
        yield* fs.writeFile(`${unknown}/file`, invalid);
        yield* fs.makeDirectory(`${cwd}/.git`);
        yield* fs.writeFile(`${cwd}/.git/config`, invalid);
        yield* fs.writeFile(`${cwd}/nul`, Buffer.from([0xff, 0]));
        yield* fs.writeFile(`${cwd}/large`, Buffer.alloc(1024 * 1024 + 1, 0xff));
        if (symlinksSupported) yield* fs.symlink(`${unknown}/file`, `${cwd}/outside`);
        for (const relativePath of [
          `${cwd}/file`,
          ".git/config",
          "nul",
          "large",
          ...(symlinksSupported ? ["outside"] : []),
        ]) {
          const error = yield* files
            .readFile({ cwd, relativePath, includeInvalidUtf8: true })
            .pipe(Effect.flip);
          expect(error._tag).toBe("WorkspaceBinaryFileError");
        }
        const unknownError = yield* files
          .readFile({
            cwd: unknown,
            relativePath: "file",
            includeInvalidUtf8: true,
          })
          .pipe(Effect.flip);
        expect(unknownError._tag).toBe("WorkspaceBinaryFileError");
      }),
    );
  });

  describe("writeFile", () => {
    const conditionalSave = {
      relativePath: "file",
      contents: "replacement",
      expectedContentSha256: NodeCrypto.hash("sha256", "original"),
    };
    const repairInput = (cwd: string, bytes: Uint8Array, contents = "fixed") => ({
      cwd,
      relativePath: "file",
      repair: { contents, expectedBytesSha256: NodeCrypto.hash("sha256", bytes) },
    });

    it.effect("publishes a complete copy and keeps a file another writer creates first", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const contents = "\uFEFFdraft π\r\n";
        const create = { contents };
        yield* files.writeFile({ cwd, relativePath: "copy", create });
        expect(Buffer.from(yield* fs.readFile(`${cwd}/copy`))).toEqual(Buffer.from(contents));

        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        vi.mocked(NodeFSP.link).mockImplementationOnce(async (stage, target) => {
          expect(await native.readFile(stage, "utf8")).toBe(contents);
          await native.writeFile(target, "other writer", { flag: "wx" });
          await native.link(stage, target);
        });
        const error = yield* files
          .writeFile({ cwd, relativePath: "race", create })
          .pipe(Effect.flip);
        expect(error._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fs.readFileString(`${cwd}/race`)).toBe("other writer");
        expect((yield* fs.readDirectory(cwd)).toSorted()).toEqual(["copy", "race"]);
      }),
    );

    it.effect("leaves no partial copy when the write fails", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const interrupted = new Error("Interrupted write");
        vi.mocked(NodeFSP.open).mockImplementationOnce(async (...args) => {
          const handle = await native.open(...args);
          handle.writeFile = async () => {
            await handle.write("part");
            throw interrupted;
          };
          return handle;
        });
        const error = yield* files
          .writeFile({ cwd, relativePath: "copy", create: { contents: "partial draft" } })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "WorkspaceFileSystemOperationError",
          cause: interrupted,
        });
        expect(yield* fs.readDirectory(cwd)).toEqual([]);
      }),
    );

    it.effect(
      "recovers an interrupted save and requires fresh bytes if repair is interrupted too",
      () =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          const file = { cwd, relativePath: "file" };
          yield* writeTextFile(cwd, "file", "\uFEFForiginal");
          const target = yield* fs.realPath(`${cwd}/file`);
          yield* fs.link(target, `${cwd}/alias`);
          const interrupt = interceptFile(target, {
            maxWriteLength: 4,
            afterFirstWrite: async () => {
              throw new Error("Interrupted write");
            },
          });
          const first = yield* Effect.scoped(
            interrupt.pipe(
              Effect.andThen(files.writeFile({ cwd, ...conditionalSave, contents: "€" })),
            ),
          ).pipe(Effect.flip);
          expect(first._tag).toBe("WorkspaceFileSystemOperationError");
          expect((yield* files.readFile(file).pipe(Effect.flip))._tag).toBe(
            "WorkspaceBinaryFileError",
          );

          const readDamaged = Effect.gen(function* () {
            const result = yield* files.readFile({ ...file, includeInvalidUtf8: true });
            const bytes = Buffer.from(yield* fs.readFile(target));
            expect(result).toEqual({
              relativePath: "file",
              contents: "",
              byteLength: bytes.length,
              truncated: false,
              readOnly: true,
              supportsConditionalWrite: true,
              supportsFileExchange: false,
              supportsCreateOnly: true,
              invalidUtf8Base64: bytes.toString("base64"),
            });
            return bytes;
          });
          const original = yield* readDamaged;
          const ordinary = yield* files
            .writeFile({
              ...file,
              contents: "π",
              expectedContentSha256: NodeCrypto.hash("sha256", original.subarray(3)),
            })
            .pipe(Effect.flip);
          expect(ordinary._tag).toBe("WorkspaceFileChangedError");
          const repair = (bytes: Uint8Array) => files.writeFile(repairInput(cwd, bytes, "π"));
          const second = yield* Effect.scoped(
            interrupt.pipe(Effect.andThen(repair(original))),
          ).pipe(Effect.flip);
          expect(second._tag).toBe("WorkspaceFileSystemOperationError");
          expect((yield* repair(original).pipe(Effect.flip))._tag).toBe(
            "WorkspaceFileChangedError",
          );
          yield* interceptFile(target, { maxWriteLength: 1 });
          yield* repair(yield* readDamaged);
          expect(Buffer.from(yield* fs.readFile(`${cwd}/alias`))).toEqual(Buffer.from("\uFEFFπ"));
          expect(yield* files.readFile({ ...file, includeInvalidUtf8: true })).toEqual({
            relativePath: "file",
            contents: "π",
            byteLength: 5,
            truncated: false,
            supportsConditionalWrite: true,
            supportsFileExchange: false,
            supportsCreateOnly: true,
          });
        }),
    );

    it.effect(
      "refuses repairs of valid, NUL-containing or oversized files even with a matching hash",
      () =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          for (const bytes of [
            Buffer.from("valid"),
            Buffer.from([0xff, 0]),
            Buffer.alloc(1024 * 1024 + 1, 0xff),
          ]) {
            yield* fs.writeFile(`${cwd}/file`, bytes);
            const error = yield* files.writeFile(repairInput(cwd, bytes)).pipe(Effect.flip);
            expect(error._tag).toBe("WorkspaceFileChangedError");
            expect(bytes.equals(yield* fs.readFile(`${cwd}/file`))).toBe(true);
          }
        }),
    );

    it.effect.each(["save", "repair"])(
      "rejects unreadable %s output before writing, counting the retained BOM",
      (operation) =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          const repair = operation === "repair";
          const bytes = repair
            ? Buffer.from([0xef, 0xbb, 0xbf, 0xff])
            : Buffer.from("\uFEFForiginal");
          yield* fs.writeFile(`${cwd}/file`, bytes);
          const save = (contents: string) =>
            files.writeFile(
              repair ? repairInput(cwd, bytes, contents) : { cwd, ...conditionalSave, contents },
            );
          const tooLarge = "π".repeat(512 * 1024 - 1);
          for (const contents of ["a\0b", "\uD800", tooLarge]) {
            const error = yield* save(contents).pipe(Effect.flip);
            expect(error._tag).toBe("WorkspaceFileSystemOperationError");
            expect(bytes.equals(yield* fs.readFile(`${cwd}/file`))).toBe(true);
          }
          const fits = tooLarge.slice(1) + "a";
          yield* save(fits);
          expect(Buffer.from("\uFEFF" + fits).equals(yield* fs.readFile(`${cwd}/file`))).toBe(true);
        }),
    );

    describe.skipIf(!nativeExchange)("checked file exchange", () => {
      it.effect("refuses replacement if the volume rejects the swap", () =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "file", "original");
          const swap = vi
            .spyOn(Exchange, "exchangeFiles")
            .mockRejectedValue(new Exchange.FileExchangeUnsupported({ cause: undefined }));
          yield* Effect.addFinalizer(() => Effect.sync(() => swap.mockRestore()));
          const { relativePath, ...exchange } = conditionalSave;
          const input =
            HostProcess.Platform.defaultValue() === "darwin"
              ? { cwd, ...conditionalSave }
              : { cwd, relativePath, exchange };
          const error = yield* files.writeFile(input).pipe(Effect.flip);
          expect(error).toMatchObject({
            _tag: "WorkspaceFileSystemOperationError",
            operation: "exchange-file",
          });
          expect(yield* fs.readFileString(`${cwd}/file`)).toBe("original");
          expect(yield* fs.readDirectory(cwd)).toEqual(["file"]);
        }),
      );

      const race = Effect.fn("race")(function* (editPublished = false) {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "file", "original");
        const target = yield* fs.realPath(`${cwd}/file`);
        const exchange = Exchange.exchangeFiles;
        const swap = vi.spyOn(Exchange, "exchangeFiles").mockImplementationOnce(async (...args) => {
          await NodeFSP.writeFile(target, "external");
          await exchange(...args);
          if (editPublished) await NodeFSP.writeFile(target, "newer");
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => swap.mockRestore()));
        const { relativePath, ...change } = conditionalSave;
        const error = yield* files
          .writeFile({ cwd, relativePath, exchange: change })
          .pipe(Effect.flip);
        return { fs, cwd, target, error };
      });

      it.effect("restores an outside edit made after the last version check", () =>
        Effect.gen(function* () {
          const { fs, cwd, target, error } = yield* race();
          expect(error._tag).toBe("WorkspaceFileChangedError");
          expect(yield* fs.readFileString(target)).toBe("external");
          expect(yield* fs.readDirectory(cwd)).toEqual(["file"]);
        }),
      );

      it.effect("keeps both outside edits when the published file also changes", () =>
        Effect.gen(function* () {
          const { fs, target, error } = yield* race(true);
          expect(yield* fs.readFileString(target)).toBe("newer");
          if (error._tag !== "WorkspaceFileSystemOperationError") throw error;
          expect(yield* fs.readFileString(error.operationPath)).toBe("external");
        }),
      );
    });

    it.effect("refuses a replacement with identical invalid bytes during a repair", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const target = `${cwd}/file`;
        const bytes = Buffer.from([0xff]);
        yield* fs.writeFile(target, bytes);
        yield* interceptFile(yield* fs.realPath(target), {
          onEnd: async () => {
            await NodeFSP.rename(target, `${cwd}/moved`);
            await NodeFSP.writeFile(target, bytes);
          },
        });
        const error = yield* files.writeFile(repairInput(cwd, bytes)).pipe(Effect.flip);
        expect(error._tag).toBe("WorkspaceFileChangedError");
        expect(bytes.equals(yield* fs.readFile(target))).toBe(true);
        expect(bytes.equals(yield* fs.readFile(`${cwd}/moved`))).toBe(true);
      }),
    );

    it.effect.each([
      { change: "edits", contents: "replacement", outside: "other bytes" },
      { change: "replaces", contents: "replacement", outside: "replacement" },
      { change: "extends", contents: "replacement", outside: "replacement!" },
      { change: "edits the tail of", contents: "new", outside: "new-host" },
      {
        change: "edits the unwritten part of",
        contents: "replacement",
        outside: "rEWginal",
        maxWriteLength: 1,
      },
    ])(
      "reports a conflict if another editor $change a hard-linked file during the write",
      ({ change, contents, outside, maxWriteLength = Buffer.byteLength(contents) }) =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          const target = `${cwd}/file`;
          yield* writeTextFile(cwd, "file", "original");
          yield* fs.link(target, `${cwd}/alias`);
          yield* interceptFile(yield* fs.realPath(target), {
            maxWriteLength,
            afterFirstWrite: async () => {
              if (change === "replaces") await NodeFSP.rename(target, `${cwd}/moved`);
              await NodeFSP.writeFile(target, outside);
            },
          });
          const error = yield* files
            .writeFile({ cwd, ...conditionalSave, contents })
            .pipe(Effect.flip);
          expect(error._tag).toBe("WorkspaceFileChangedError");
          expect(yield* fs.readFileString(target)).toBe(outside);
        }),
    );

    it.effect("reports a concurrent edit to the unchanged tail of a hard-linked file", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "file", "original");
        const target = yield* fs.realPath(`${cwd}/file`);
        yield* fs.link(target, `${cwd}/alias`);
        yield* interceptFile(target, {
          beforeFirstWrite: async (open) => {
            await using other = await open(target, "r+");
            await other.write("!", 7);
          },
        });
        const result = yield* files
          .writeFile({ cwd, ...conditionalSave, contents: "Original" })
          .pipe(Effect.result);
        expect(yield* fs.readFileString(target)).toBe("Origina!");
        expect(Result.isFailure(result) && result.failure._tag).toBe("WorkspaceFileChangedError");
      }),
    );

    it.effect.each(["edited", "replaced", "moved"])(
      "rejects a save if the target is %s while checking its contents",
      (change) =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          const target = `${cwd}/file`;
          yield* writeTextFile(cwd, "file", "original");
          yield* interceptFile(yield* fs.realPath(target), {
            onEnd: async () => {
              if (change === "edited") {
                await NodeFSP.writeFile(target, "external");
                await NodeFSP.utimes(target, 1, 1);
              } else {
                await NodeFSP.rename(target, `${cwd}/moved`);
                if (change === "replaced") await NodeFSP.writeFile(target, "original");
              }
            },
          });
          const error = yield* files.writeFile({ cwd, ...conditionalSave }).pipe(Effect.flip);
          expect(error._tag).toBe("WorkspaceFileChangedError");
          if (change === "edited") {
            expect(yield* fs.readFileString(target)).toBe("external");
            return;
          }
          expect(yield* fs.readFileString(`${cwd}/moved`)).toBe("original");
          if (change === "moved") expect(yield* fs.exists(target)).toBe(false);
          else expect(yield* fs.readFileString(target)).toBe("original");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects a symlink redirected while checking its contents",
      () =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "first", "original");
          yield* writeTextFile(cwd, "second", "original");
          yield* fs.symlink("first", `${cwd}/file`);
          yield* interceptFile(yield* fs.realPath(`${cwd}/file`), {
            onEnd: async () => {
              await NodeFSP.unlink(`${cwd}/file`);
              await NodeFSP.symlink("second", `${cwd}/file`);
            },
          });
          const error = yield* files.writeFile({ cwd, ...conditionalSave }).pipe(Effect.flip);
          expect(error._tag).toBe("WorkspaceFileChangedError");
          expect(yield* fs.readFileString(`${cwd}/first`)).toBe("original");
          expect(yield* fs.readFileString(`${cwd}/second`)).toBe("original");
        }),
    );

    it.effect("refuses a checked exchange of a file with multiple hard links", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const { relativePath, ...exchange } = conditionalSave;
        yield* writeTextFile(cwd, relativePath, "original");
        yield* fs.link(`${cwd}/file`, `${cwd}/alias`);
        const error = yield* files.writeFile({ cwd, relativePath, exchange }).pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "WorkspaceFileSystemOperationError",
          operation: "exchange-file",
        });
        expect(yield* fs.readFileString(`${cwd}/alias`)).toBe("original");
      }),
    );

    it.effect("accepts only one competing save through different hard links to the same file", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const original = "café\r\noriginal contents";
        const expectedContentSha256 = NodeCrypto.hash("sha256", original);
        yield* writeTextFile(cwd, "file", "\uFEFF" + original);
        yield* fs.link(path.join(cwd, "file"), path.join(cwd, "hardlink"));
        const alias = symlinksSupported ? "alias" : "hardlink";
        if (symlinksSupported) yield* fs.symlink("hardlink", path.join(cwd, alias));

        // Readback can detect a conflict after both saves have already written.
        const root = yield* fs.realPath(cwd);
        let writes = 0;
        yield* interceptFile([path.join(root, "file"), path.join(root, "hardlink")], {
          afterFirstWrite: async () => {
            writes++;
          },
        });
        const save = (relativePath: string, contents: string) =>
          files
            .writeFile({ cwd, relativePath, contents, expectedContentSha256 })
            .pipe(Effect.result);
        const saves = yield* Effect.all([save("file", "first"), save(alias, "second")], {
          concurrency: "unbounded",
        });
        expect(saves.filter(Result.isFailure).map((r) => r.failure._tag)).toEqual([
          "WorkspaceFileChangedError",
        ]);
        expect(writes).toBe(1);
        const winner = Result.isSuccess(saves[0]) ? "first" : "second";
        for (const name of ["file", "hardlink"]) {
          expect(Buffer.from(yield* fs.readFile(path.join(cwd, name)))).toEqual(
            Buffer.from("\uFEFF" + winner),
          );
        }
      }),
    );

    it.effect(
      "does not recreate a missing file or replace a file that grew past the read limit",
      () =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const prefix = "x".repeat(1024 * 1024);
          yield* writeTextFile(cwd, "large", prefix + "y");
          for (const [relativePath, original] of [
            ["missing", ""],
            ["large", prefix],
          ] as const) {
            const error = yield* files
              .writeFile({
                cwd,
                relativePath,
                contents: "edited",
                expectedContentSha256: NodeCrypto.hash("sha256", original),
              })
              .pipe(Effect.flip);
            expect(error._tag).toBe("WorkspaceFileChangedError");
          }
          expect(yield* fs.exists(path.join(cwd, "missing"))).toBe(false);
          expect((yield* fs.readFileString(path.join(cwd, "large"))) === prefix + "y").toBe(true);
        }),
    );

    it.effect("rejects writes outside a known workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "plan.md", contents: "# nope\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
        expect(yield* fileSystem.readDirectory(cwd)).toEqual([]);
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("invalidates workspace entry search cache after writes", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/existing.ts", "export {};\n");

        const beforeWrite = yield* workspaceEntries.list({ cwd });
        expect(beforeWrite.entries.some((entry) => entry.path === "plans/effect-rpc.md")).toBe(
          false,
        );

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });

        const afterWrite = yield* workspaceEntries.list({ cwd });
        expect(afterWrite.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "plans/effect-rpc.md" })]),
        );
        expect(afterWrite.truncated).toBe(false);
      }),
    );

    it.effect("saves over an existing file without rescanning the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/main.ts", "export {};\n");

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "src/main.ts",
          contents: "export const edited = true;\n",
        });

        expect(yield* fileSystem.readFileString(path.join(cwd, "src/main.ts"))).toBe(
          "export const edited = true;\n",
        );

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const written = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents: "edited",
          });
          expect(yield* fileSystem.readFileString(path.join(cwd, "report.txt"))).toBe(
            "ordinary file",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("edited");
          expect(written.relativePath).toBe(relativePath);
        }
      }).pipe(
        Effect.provide(
          Layer.fresh(WorkspaceFileSystem.layer).pipe(
            Layer.provide(layerKnownWorkspacesTest),
            Layer.provide(WorkspacePaths.layer),
            Layer.provide(
              Layer.mock(WorkspaceEntries.WorkspaceEntries)({
                refresh: () => Effect.die("An overwrite rescanned the workspace."),
              }),
            ),
          ),
        ),
      ),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        for (const relativePath of ["../escape.md", "../escape.md ", " folder/../../escape.md"]) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath, contents: "# nope\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "existing.md", "outside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "existing.md"),
            path.join(cwd, "linked-file.md"),
          );
          yield* fileSystem.symlink(
            path.join(outsideDir, "missing.md"),
            path.join(cwd, "dangling.md"),
          );

          for (const relativePath of [
            "linked-dir/new.md",
            "linked-dir/nested/new.md",
            "linked-file.md",
          ]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, contents: "# nope\n" })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          const danglingError = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.md", contents: "# nope\n" })
            .pipe(Effect.flip);
          expect(danglingError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileSystemOperationError,
          );
          expect(danglingError).toMatchObject({ operation: "realpath-target" });

          for (const relativePath of ["linked-file.md", "dangling.md"]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, create: { contents: "draft" } })
              .pipe(Effect.flip);
            expect(error._tag).toBe("WorkspaceFileChangedError");
          }
          const outside = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "linked-dir/new.md", create: { contents: "draft" } })
            .pipe(Effect.flip);
          expect(outside).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);

          expect((yield* fileSystem.readDirectory(outsideDir)).toSorted()).toEqual(["existing.md"]);
          expect(yield* fileSystem.readFileString(path.join(outsideDir, "existing.md"))).toBe(
            "outside\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "writes through symlinks that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir;
          const cwd = path.join(parentDir, "workspace");
          const cwdAlias = path.join(parentDir, "workspace-alias");
          yield* writeTextFile(cwd, "docs/README.md", "old\n");
          yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "docs-alias"));
          yield* fileSystem.symlink("docs/README.md", path.join(cwd, "README.md"));
          yield* fileSystem.symlink(cwd, cwdAlias);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "docs-alias/plans/plan.md",
            contents: "# Plan\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "README.md",
            contents: "new\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: cwdAlias,
            relativePath: "notes.md",
            contents: "notes\n",
          });
          // `..` after a link in cwd is resolved by name, as for the relative path.
          yield* fileSystem.symlink(path.join(cwd, "docs/plans"), path.join(cwd, "plans-alias"));
          yield* workspaceFileSystem.writeFile({
            cwd: `${path.join(cwd, "plans-alias")}${path.sep}..`,
            relativePath: "dotdot.md",
            contents: "dotdot\n",
          });

          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/plans/plan.md"))).toBe(
            "# Plan\n",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/README.md"))).toBe("new\n");
          expect(yield* fileSystem.readLink(path.join(cwd, "README.md"))).toBe("docs/README.md");
          expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("notes\n");
          expect(yield* fileSystem.readFileString(path.join(cwd, "dotdot.md"))).toBe("dotdot\n");
        }),
    );

    // On Windows `\` is a separator, so the name cannot exist there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a backslash in a file name as part of the name",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "a\\b.md", "old\n");

          yield* workspaceFileSystem.writeFile({ cwd, relativePath: "a\\b.md", contents: "new\n" });

          expect(
            (yield* workspaceFileSystem.readFile({ cwd, relativePath: "a\\b.md" })).contents,
          ).toBe("new\n");
          expect(yield* fileSystem.readDirectory(cwd)).toEqual(["a\\b.md"]);
        }),
    );

    it.effect("refuses writes into git's own folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, ".bare/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/objects/info/packs");
        yield* writeTextFile(cwd, ".bare/refs/heads/main");
        yield* writeTextFile(cwd, ".bare/hooks/pre-push.sample");
        // Only a linked worktree's `.git` file ends the upward check, not any `.git` folder.
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/hooks/.git"));
        yield* writeTextFile(cwd, ".bare/worktrees/main/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/worktrees/main/commondir", "../..\n");
        if (symlinksSupported) yield* fileSystem.symlink(".git", path.join(cwd, "docs"));

        for (const [folder, relativePath] of [
          [cwd, ".git/config"],
          [cwd, ".git/hooks/pre-commit"],
          [cwd, "sub/.git"],
          [cwd, ".GIT/config"],
          [cwd, ".gıt/config"],
          [cwd, ".git. /config"],
          [cwd, ".git::$INDEX_ALLOCATION/config"],
          [cwd, "GIT~1/config"],
          [path.join(cwd, ".git"), "config"],
          [cwd, ".bare/config"],
          [path.join(cwd, ".bare"), "hooks/post-checkout"],
          [path.join(cwd, ".bare/hooks"), "post-checkout"],
          [path.join(cwd, ".bare/worktrees/main"), "commondir"],
          ...(symlinksSupported ? [[cwd, "docs/config"] as const] : []),
        ] as const) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd: folder, relativePath, contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        expect(yield* fileSystem.readFileString(path.join(cwd, ".git/config"))).toBe("[core]\n");
        expect(yield* fileSystem.exists(path.join(cwd, ".bare/config"))).toBe(false);
        expect((yield* fileSystem.readDirectory(path.join(cwd, ".bare/hooks"))).toSorted()).toEqual(
          [".git", "pre-push.sample"],
        );
        expect(yield* fileSystem.exists(path.join(cwd, "sub"))).toBe(false);
        expect(
          yield* fileSystem.readFileString(path.join(cwd, ".bare/worktrees/main/commondir")),
        ).toBe("../..\n");
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses writes through a git config that links to a file outside git's folders",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "shared/config", "[core]\n");
          yield* fileSystem.makeDirectory(path.join(cwd, ".git"));
          yield* fileSystem.symlink("../shared/config", path.join(cwd, ".git/config"));

          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: ".git/config", contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(yield* fileSystem.readFileString(path.join(cwd, "shared/config"))).toBe(
            "[core]\n",
          );
        }),
    );

    it.effect("writes files that sit beside git's folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* makeTempDir;
        const bare = path.join(parentDir, "repo.git");
        yield* writeTextFile(bare, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(bare, "objects/info/packs");
        yield* writeTextFile(bare, "refs/heads/main");
        yield* writeTextFile(bare, "main/.git", `gitdir: ${path.join(bare, "worktrees/main")}\n`);

        for (const [cwd, relativePath] of [
          [path.join(bare, "main"), ".gitignore"],
          [path.join(bare, "main"), ".gitattributes"],
          [path.join(bare, "main"), ".github/workflows/ci.yml"],
          [path.join(bare, "main"), "vendor/lib.git/README.md"],
          [path.join(bare, "main/.github"), "CODEOWNERS"],
          [bare, "main/plan.md"],
        ] as const) {
          yield* workspaceFileSystem.writeFile({ cwd, relativePath, contents: "ok\n" });
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("ok\n");
        }
      }),
    );
  });
});

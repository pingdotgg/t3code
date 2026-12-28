import * as NodeServices from "@effect/platform-node/NodeServices";
import { FileFinder } from "@ff-labs/fff-node";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

const layerTest = WorkspaceEntries.layer.pipe(
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn(function* (opts?: { prefix?: string; git?: boolean }) {
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: opts?.prefix ?? "t3code-workspace-entries-",
  });
  if (opts?.git) {
    yield* git(dir, ["init"]);
  }
  return dir;
});

function writeTextFile(
  cwd: string,
  relativePath: string,
  contents = "",
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const absolutePath = path.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
    yield* fileSystem.writeFileString(absolutePath, contents);
  });
}

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    const result = yield* process.run({
      operation: "WorkspaceEntries.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const searchWorkspaceEntries = (input: {
  cwd: string;
  query: string;
  limit: number;
  kind?: "file" | "directory";
}) =>
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    return yield* workspaceEntries.search(input);
  });

const appendSeparator = (input: string) =>
  Effect.map(HostProcess.Platform, (platform) =>
    input.endsWith("/") || input.endsWith("\\")
      ? input
      : `${input}${platform === "win32" ? "\\" : "/"}`,
  );

it.layer(layerTest, { excludeTestServices: true })("WorkspaceEntries", (it) => {
  describe("list", () => {
    it.effect("lists immediate children including ignored and empty directories", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        yield* writeTextFile(cwd, "tracked.txt");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\n.env\ntracked.txt\n");
        yield* writeTextFile(cwd, ".env", "secret=value");
        if (platform !== "win32") yield* writeTextFile(cwd, ":(draft).md");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js");
        // Git labels only the ignored ancestor of a path it reads literally.
        yield* writeTextFile(cwd, "node_modules/pkg/[id].js");
        yield* writeTextFile(cwd, "src/index.ts");
        yield* fileSystem.makeDirectory(path.join(cwd, "empty"));
        yield* git(cwd, ["init", "sub"]);
        yield* writeTextFile(cwd, "sub/.gitignore", "dist/\n");
        yield* writeTextFile(cwd, "sub/dist/out.js");
        const gitlink = yield* git(cwd, ["hash-object", "tracked.txt"]);
        yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},sub`]);
        // A nested clone that isn't a submodule keeps the outer repository's ignore rules.
        yield* git(cwd, ["init", "node_modules/pkg"]);
        yield* git(cwd, ["init", "sub/dist"]);

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
        expect(root.entries).toEqual(
          expect.arrayContaining([
            { path: ".env", kind: "file", ignored: true },
            { path: "node_modules", kind: "directory", ignored: true },
            { path: "src", kind: "directory" },
            { path: "empty", kind: "directory" },
            { path: "tracked.txt", kind: "file" },
            ...(platform === "win32" ? [] : [{ path: ":(draft).md", kind: "file" }]),
          ]),
        );
        expect(root.entries.some((entry) => entry.path.includes("/"))).toBe(false);
        expect(root.entries.some((entry) => entry.path === ".git")).toBe(false);
        expect(root.truncated).toBe(false);
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "node_modules/pkg" })).toEqual({
          entries: expect.arrayContaining([
            { path: "node_modules/pkg/index.js", kind: "file", ignored: true },
            { path: "node_modules/pkg/[id].js", kind: "file", ignored: true },
          ]),
          truncated: false,
        });
        // Git refuses pathspecs inside a submodule from the outer repository.
        expect((yield* workspaceEntries.list({ cwd, directoryPath: "sub" })).entries).toEqual(
          expect.arrayContaining([
            { path: "sub/.gitignore", kind: "file" },
            { path: "sub/dist", kind: "directory", ignored: true },
          ]),
        );
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "sub/dist" })).toEqual({
          entries: [{ path: "sub/dist/out.js", kind: "file", ignored: true }],
          truncated: false,
        });
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "empty" })).toEqual({
          entries: [],
          truncated: false,
        });
      }),
    );

    it.effect("normalizes the large ignored directory fast path", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-large-ignore-", git: true });
        const nfdName = "시안".normalize("NFD");
        yield* writeTextFile(cwd, ".gitignore", `${nfdName}/\n`);
        yield* Effect.forEach(
          Array.from({ length: 1001 }, (_, index) => index),
          (index) => writeTextFile(cwd, `${nfdName}/${index}.txt`),
          { concurrency: "unbounded", discard: true },
        );
        const darwinLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(WorkspacePaths.layer),
          Layer.provide(VcsProcess.layer),
          Layer.provide(NodeServices.layer),
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        );
        const listed = yield* Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          return yield* workspaceEntries.list({ cwd, directoryPath: "시안" });
        }).pipe(Effect.provide(darwinLayer));

        expect(listed.entries).toHaveLength(1001);
        expect(listed.entries).toContainEqual({ path: "시안/0.txt", kind: "file", ignored: true });
        expect(listed.entries).toContainEqual({
          path: "시안/1000.txt",
          kind: "file",
          ignored: true,
        });
      }),
    );

    it.effect("lists symlinks as what they point to, hiding ones that cannot be opened", () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const cwd = yield* makeTempDir({ git: true });
        const outside = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "real.txt");
        yield* writeTextFile(cwd, "realdir/nested.txt");
        yield* writeTextFile(outside, "outside.txt");
        yield* fileSystem.symlink("real.txt", path.join(cwd, "link.txt"));
        yield* fileSystem.symlink("realdir", path.join(cwd, "linkdir"));
        yield* fileSystem.symlink(outside, path.join(cwd, "outside-link"));
        yield* fileSystem.symlink(".git", path.join(cwd, "git-link"));
        yield* fileSystem.symlink("missing", path.join(cwd, "dangling"));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
        expect(root.entries.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
          { path: "link.txt", kind: "file" },
          { path: "linkdir", kind: "directory" },
          { path: "outside-link", kind: "directory" },
          { path: "real.txt", kind: "file" },
          { path: "realdir", kind: "directory" },
        ]);
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "linkdir" })).toEqual({
          entries: [{ path: "linkdir/nested.txt", kind: "file" }],
          truncated: false,
        });
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "outside-link" })).toEqual({
          entries: [{ path: "outside-link/outside.txt", kind: "file" }],
          truncated: false,
        });
      }),
    );

    it.effect("rejects directory traversal and git internals", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const outside = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, ".git/HEAD");
        yield* writeTextFile(outside, "repo/.git/HEAD");
        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") {
          yield* fileSystem.symlink(path.join(outside, "repo/.git"), path.join(cwd, "external"));
        }
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        for (const directoryPath of [
          "../",
          outside,
          ".git",
          "missing",
          ...(platform !== "win32" ? ["external"] : []),
        ]) {
          const error = yield* workspaceEntries.list({ cwd, directoryPath }).pipe(Effect.flip);
          expect(error._tag).toBe("WorkspaceEntriesReadDirectoryError");
        }
      }),
    );

    it.effect("includes images and other binary files in non-git workspace indexes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const imagePaths = ["photo.png", "photo.jpg", "photo.jpeg"];
        const binaryPaths = [...imagePaths, "document.pdf", "archive.zip", "data.bin"];
        for (const filePath of binaryPaths) {
          yield* writeTextFile(cwd, filePath, "\0binary contents\n");
        }
        yield* writeTextFile(cwd, "notes.txt", "plain text\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const expectedPaths = [...binaryPaths, "notes.txt"].toSorted();
        const listed = yield* workspaceEntries.list({ cwd });
        expect(listed.entries.map((entry) => entry.path).toSorted()).toEqual(expectedPaths);
        expect(listed.truncated).toBe(false);

        const searched = yield* workspaceEntries.search({
          cwd,
          query: "",
          limit: 100,
          kind: "file",
        });
        expect(searched.entries.map((entry) => entry.path).toSorted()).toEqual(expectedPaths);
        expect(searched.truncated).toBe(false);

        const images = yield* workspaceEntries.search({
          cwd,
          query: "",
          limit: 100,
          imageOnly: true,
        });
        expect(images.entries.map((entry) => entry.path).toSorted()).toEqual(imagePaths.toSorted());
        expect(images.truncated).toBe(false);
      }),
    );
  });

  describe("listIgnoredFiles", () => {
    it.effect("lists ignored files with sizes and skips wholly ignored folders", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\n.env*\n");
        yield* writeTextFile(cwd, ".env", "A=1");
        yield* writeTextFile(cwd, "apps/web/index.ts", "y");
        yield* git(cwd, ["add", "apps/web/index.ts"]);
        yield* writeTextFile(cwd, "apps/web/.env.local", "B=22");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js", "x");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        expect(yield* workspaceEntries.listIgnoredFiles({ cwd })).toEqual({
          files: [
            { path: ".env", byteLength: 3 },
            { path: "apps/web/.env.local", byteLength: 4 },
          ],
          truncated: false,
        });
      }),
    );

    it.effect("normalizes ignored file paths from decomposed Git output", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-ignored-korean-", git: true });
        const nfdFile = "시안.txt".normalize("NFD");
        yield* writeTextFile(cwd, ".gitignore", `${nfdFile}\n`);
        yield* writeTextFile(cwd, nfdFile, "secret");
        const darwinLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(WorkspacePaths.layer),
          Layer.provide(VcsProcess.layer),
          Layer.provide(NodeServices.layer),
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        );
        const result = yield* Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          return yield* workspaceEntries.listIgnoredFiles({ cwd, query: "시안" });
        }).pipe(Effect.provide(darwinLayer));

        expect(result).toEqual({
          files: [{ path: "시안.txt", byteLength: 6 }],
          truncated: false,
        });
      }),
    );
  });

  describe("search", () => {
    it.effect("applies the file filter before limiting search results", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-file-limit-" });
        yield* writeTextFile(cwd, "src/index.ts");
        yield* writeTextFile(cwd, "src/internal.ts");

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "src",
          limit: 1,
          kind: "file",
        });

        // Native ranking can put either matching file first.
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.kind).toBe("file");
        expect(["src/index.ts", "src/internal.ts"]).toContain(result.entries[0]?.path);
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("matches glob metacharacters in the query literally", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-brackets-" });
        yield* writeTextFile(cwd, "src/app/game/[id]/index.tsx");
        yield* writeTextFile(cwd, "src/foo{bar}.ts");
        yield* writeTextFile(cwd, "src/main.ts");
        yield* writeTextFile(cwd, "src/notes.md");
        // Windows does not allow "?" in a file name.
        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") yield* writeTextFile(cwd, "docs/What is new?.md");

        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10 }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path)),
          );

        for (const query of ["game/[i", "game/[id]"]) {
          expect(yield* search(query)).toContain("src/app/game/[id]/index.tsx");
        }
        expect(yield* search("foo{bar}.ts")).toContain("src/foo{bar}.ts");
        if (platform !== "win32") {
          expect(yield* search("what is new?")).toEqual(["docs/What is new?.md"]);
        }
        expect(yield* search("src/ma?n.ts")).toEqual(["src/main.ts"]);
        expect(yield* search("src/main.ts?")).toEqual([]);
        expect((yield* search("*.{ts,tsx}")).toSorted()).toEqual([
          "src/app/game/[id]/index.tsx",
          "src/foo{bar}.ts",
          "src/main.ts",
        ]);
        expect((yield* search("*.{ts}")).toSorted()).toEqual(["src/foo{bar}.ts", "src/main.ts"]);
        expect(yield* search("src/{main}.ts")).toEqual(["src/main.ts"]);
        expect(yield* search("src/{foo{bar},notes}.md")).toEqual(["src/notes.md"]);
      }),
    );

    it.effect("keeps the case of glob words, which fff matches case-sensitively", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-glob-case-" });
        yield* writeTextFile(cwd, "README.md");
        yield* writeTextFile(cwd, "src/Components/Button.tsx");
        yield* writeTextFile(cwd, "src/Components/Modal.tsx");
        yield* writeTextFile(cwd, "src/index.ts");

        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );

        expect(yield* search("*README*")).toEqual(["README.md"]);
        expect(yield* search("src/Components/*.tsx")).toEqual([
          "src/Components/Button.tsx",
          "src/Components/Modal.tsx",
        ]);
        expect(yield* search("*.TS")).toEqual(["src/index.ts"]);
        expect(yield* search("Readme")).toEqual(["README.md"]);
      }),
    );

    it.effect("composes Korean names from decomposed filesystem paths", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-korean-names-" });
        const nfdName = "시안".normalize("NFD");
        const nfdFile = "보고서.md".normalize("NFD");
        const nfdContents = "설명".normalize("NFD");
        yield* writeTextFile(cwd, `${nfdName}/${nfdFile}`, `${nfdContents}\nneedle`);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nfdLink = "링크.md".normalize("NFD");
        yield* fileSystem.symlink(`${nfdName}/${nfdFile}`, path.join(cwd, nfdLink));
        const darwinLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(WorkspacePaths.layer),
          Layer.provide(VcsProcess.layer),
          Layer.provide(NodeServices.layer),
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        );

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "시안 보고서",
          limit: 10,
          kind: "file",
        }).pipe(Effect.provide(darwinLayer));
        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" }).pipe(
            Effect.map((searchResult) => searchResult.entries.map((entry) => entry.path)),
            Effect.provide(darwinLayer),
          );

        expect(result.entries).toEqual([{ path: "시안/보고서.md", kind: "file" }]);
        expect(yield* search("시안/보고서.md")).toEqual(["시안/보고서.md"]);
        expect(yield* search("시안/*.md")).toEqual(["시안/보고서.md"]);
        const linked = yield* search("링크.md");
        expect(linked[0]).toBe("링크.md");
        expect(yield* search("링크*.md")).toContain("링크.md");
        const listed = yield* Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          return yield* workspaceEntries.list({ cwd });
        }).pipe(Effect.provide(darwinLayer));
        expect(listed.entries).toContainEqual({ path: "시안/보고서.md", kind: "file" });
        expect(listed.entries).toContainEqual({ path: "링크.md", kind: "file" });
        const folderListed = yield* Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          return yield* workspaceEntries.list({ cwd, directoryPath: "시안" });
        }).pipe(Effect.provide(darwinLayer));
        expect(folderListed.entries).toEqual([{ path: "시안/보고서.md", kind: "file" }]);
        const contents = yield* Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          return yield* workspaceEntries.searchContents({
            cwd,
            query: "설명",
            limit: 10,
            caseSensitive: true,
            wholeWord: false,
            useRegex: false,
          });
        }).pipe(Effect.provide(darwinLayer));
        expect(contents.matches.map((match) => match.path)).toEqual(["시안/보고서.md"]);
      }),
    );

    it.effect("excludes gitignored paths for git repositories", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-gitignore-", git: true });
        yield* writeTextFile(cwd, ".gitignore", ".convex/\nconvex/\nignored.txt\n");
        yield* writeTextFile(cwd, "src/keep.ts", "export {};");
        yield* writeTextFile(cwd, "ignored.txt", "ignore me");
        yield* writeTextFile(cwd, ".convex/local-storage/data.json", "{}");
        yield* writeTextFile(cwd, "convex/UOoS-l/convex_local_storage/modules/data.json", "{}");
        yield* writeTextFile(cwd, ".git/info/exclude", "info-excluded.txt\n");
        yield* writeTextFile(cwd, "info-excluded.txt", "ignore me");
        yield* writeTextFile(cwd, ".git/configured-excludes", "configured-excluded.txt\n");
        yield* git(cwd, ["config", "core.excludesFile", ".git/configured-excludes"]);
        yield* writeTextFile(cwd, "configured-excluded.txt", "ignore me");

        const result = yield* searchWorkspaceEntries({ cwd, query: "", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain("src");
        expect(paths).toContain("src/keep.ts");
        expect(paths).not.toContain("ignored.txt");
        expect(paths).not.toContain("info-excluded.txt");
        expect(paths).not.toContain("configured-excluded.txt");
        expect(paths.some((entryPath) => entryPath.startsWith(".convex/"))).toBe(false);
        expect(paths.some((entryPath) => entryPath.startsWith("convex/"))).toBe(false);
      }),
    );

    it.effect("excludes the .git file of a linked worktree or submodule", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-gitfile-" });
        const gitDirs = yield* makeTempDir({ prefix: "t3code-workspace-gitdirs-" });
        yield* git(cwd, ["init", `--separate-git-dir=${gitDirs}/root`]);
        yield* git(cwd, ["init", `--separate-git-dir=${gitDirs}/sub`, "vendor/sub"]);
        yield* writeTextFile(cwd, ".gitmodules", "");
        yield* writeTextFile(cwd, "vendor/sub/lib.ts", "export {};");

        const result = yield* searchWorkspaceEntries({ cwd, query: "git", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain(".gitmodules");
        expect(paths).not.toContain(".git");
        expect(paths).not.toContain("vendor/sub/.git");
      }),
    );

    it.effect("retries the worktree listing without -z only on a Git usage error", () =>
      Effect.gen(function* () {
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const listings: Array<ReadonlyArray<string>> = [];
        const wrappedVcsProcess = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) => {
              if (input.operation !== "WorkspaceEntries.listWorktrees") {
                return vcsProcess.run(input);
              }
              listings.push(input.args);
              return input.args.includes("-z")
                ? Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(129),
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  })
                : vcsProcess.run(input);
            },
          }),
        );
        const workspaceEntriesLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(wrappedVcsProcess),
        );

        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-nested-wt-", git: true });
        yield* writeTextFile(cwd, ".gitignore", ".worktrees/\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);
        yield* git(cwd, ["worktree", "add", ".worktrees/x"]);
        yield* writeTextFile(cwd, ".worktrees/x/src/only.ts");

        const result = yield* searchWorkspaceEntries({ cwd, query: "src/only.ts", limit: 10 }).pipe(
          Effect.provide(workspaceEntriesLayer),
        );

        expect(result.entries).toContainEqual({ path: ".worktrees/x/src/only.ts", kind: "file" });
        expect(listings).toEqual([
          ["worktree", "list", "--porcelain", "-z"],
          ["worktree", "list", "--porcelain"],
        ]);
      }),
    );

    it.effect("finds pasted paths that already name a nested worktree", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, ".gitignore", ".worktrees/\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);
        yield* git(cwd, ["worktree", "add", ".worktrees/x"]);
        yield* git(cwd, ["worktree", "add", ".worktrees/xyz"]);
        yield* writeTextFile(cwd, ".worktrees/x/src/only.ts");
        yield* writeTextFile(cwd, ".worktrees/xyz/src/only.ts");
        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );

        expect(yield* search(".worktrees/x/src/only.ts")).toEqual([".worktrees/x/src/only.ts"]);

        expect(
          yield* search(String.raw`.worktrees\x\src\only.ts`).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
          ),
        ).toEqual([".worktrees/x/src/only.ts"]);

        // A pasted POSIX path can contain a literal backslash and must not select its slash sibling.
        if (!(yield* HostProcess.isWindows)) {
          const literal = String.raw`src/back\slash.ts`;
          yield* writeTextFile(cwd, `.worktrees/x/${literal}`);
          yield* writeTextFile(cwd, ".worktrees/x/src/back/slash.ts");
          expect(yield* search(literal)).toEqual([`.worktrees/x/${literal}`]);
        }
        // `x` holds a `.worktrees/x` directory of its own, absent from the parent.
        yield* writeTextFile(cwd, ".worktrees/x/.worktrees/x/inner.ts");
        expect(yield* search(".worktrees/x/inner.ts")).toEqual([
          ".worktrees/x/.worktrees/x/inner.ts",
        ]);
        expect(yield* search("src/only.ts")).toEqual([
          ".worktrees/x/src/only.ts",
          ".worktrees/xyz/src/only.ts",
        ]);
      }),
    );

    it.effect("finds decomposed paths in nested worktrees", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const nfdWorktree = "시안".normalize("NFD");
        const nfdFile = "보고서.md".normalize("NFD");
        yield* writeTextFile(cwd, ".gitignore", `${nfdWorktree}/\n`);
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);
        yield* git(cwd, ["worktree", "add", nfdWorktree]);
        yield* writeTextFile(cwd, `${nfdWorktree}/${nfdFile}`);
        const darwinLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(WorkspacePaths.layer),
          Layer.provide(VcsProcess.layer),
          Layer.provide(NodeServices.layer),
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        );

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "시안/보고서.md",
          limit: 10,
          kind: "file",
        }).pipe(Effect.provide(darwinLayer));

        expect(result.entries).toEqual([{ path: "시안/보고서.md", kind: "file" }]);
      }),
    );

    it.effect("keeps nested worktrees under decomposed project roots", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const container = yield* makeTempDir();
        const nfdProject = path.join(container, "프로젝트".normalize("NFD"));
        const nfcProject = path.join(container, "프로젝트");
        yield* fileSystem.makeDirectory(nfdProject);
        yield* git(nfdProject, ["init"]);
        yield* writeTextFile(nfdProject, ".gitignore", ".worktrees/\n");
        yield* git(nfdProject, ["add", "."]);
        yield* git(nfdProject, [
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "commit",
          "-m",
          "init",
        ]);
        yield* git(nfdProject, ["worktree", "add", ".worktrees/x"]);
        yield* writeTextFile(nfdProject, ".worktrees/x/src/only.ts");
        yield* fileSystem.symlink(nfdProject, nfcProject);

        const wrappedVcsProcess = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              vcsProcess
                .run(input)
                .pipe(
                  Effect.map((result) =>
                    input.operation === "WorkspaceEntries.listWorktrees"
                      ? { ...result, stdout: result.stdout.replaceAll(nfdProject, nfcProject) }
                      : result,
                  ),
                ),
          }),
        );
        const darwinLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(WorkspacePaths.layer),
          Layer.provide(wrappedVcsProcess),
          Layer.provide(NodeServices.layer),
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        );

        const result = yield* searchWorkspaceEntries({
          cwd: nfdProject,
          query: "src/only.ts",
          limit: 10,
          kind: "file",
        }).pipe(Effect.provide(darwinLayer));

        expect(result.entries).toEqual([{ path: ".worktrees/x/src/only.ts", kind: "file" }]);
      }),
    );

    it.effect("lists worktrees once outside a Git repository", () =>
      Effect.gen(function* () {
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const listings: Array<VcsProcess.VcsProcessInput> = [];
        const wrappedVcsProcess = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) => {
              if (input.operation === "WorkspaceEntries.listWorktrees") {
                listings.push(input);
              }
              return vcsProcess.run(input);
            },
          }),
        );
        const workspaceEntriesLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(wrappedVcsProcess),
        );
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-no-repo-" });

        yield* searchWorkspaceEntries({ cwd, query: "src/only.ts", limit: 10 }).pipe(
          Effect.provide(workspaceEntriesLayer),
        );

        expect(listings).toHaveLength(1);
      }),
    );

    it.effect("asks Git for nested worktrees only when the checkout may have some", () =>
      Effect.gen(function* () {
        const vcsProcess = yield* VcsProcess.VcsProcess;
        const listedIn: Array<string> = [];
        const wrappedVcsProcess = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) => {
              // Count only the first `-z` call; pre-2.36 Git retries without it.
              if (
                input.operation === "WorkspaceEntries.listWorktrees" &&
                input.args.includes("-z")
              ) {
                listedIn.push(input.cwd);
              }
              return vcsProcess.run(input);
            },
          }),
        );
        const workspaceEntriesLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(wrappedVcsProcess),
        );
        const search = (cwd: string) =>
          searchWorkspaceEntries({ cwd, query: "src/only.ts", limit: 10 }).pipe(
            Effect.map((result) => result.entries),
            Effect.provide(workspaceEntriesLayer),
          );
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, ".gitignore", ".worktrees/\nwt/\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"]);

        expect(yield* search(cwd)).toEqual([]);
        expect(listedIn).toEqual([]);

        yield* git(cwd, ["worktree", "add", ".worktrees/x"]);
        yield* writeTextFile(cwd, ".worktrees/x/src/only.ts");
        expect(yield* search(cwd)).toEqual([{ path: ".worktrees/x/src/only.ts", kind: "file" }]);
        expect(listedIn).toEqual([cwd]);

        // Git skips an inner `.git` without HEAD and objects and finds the parent repository.
        const inner = (yield* Path.Path).join(cwd, "sub");
        yield* writeTextFile(inner, ".gitignore", "wt/\n");
        yield* writeTextFile(inner, ".git/refs/heads/main");
        yield* git(cwd, ["worktree", "add", "sub/wt"]);
        yield* writeTextFile(inner, "wt/src/only.ts");
        expect(yield* search(inner)).toEqual([{ path: "wt/src/only.ts", kind: "file" }]);
        expect(listedIn).toEqual([cwd, inner]);
      }),
    );

    it.effect("indexes symlinked files and directories inside the workspace", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlinks-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src", path.join(cwd, "src-link"));
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "index-link.ts"));
        const symlinkEntries = [
          { kind: "directory", path: "src-link" },
          { kind: "file", path: "index-link.ts" },
        ];

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const searched = yield* searchWorkspaceEntries({ cwd, query: "link", limit: 100 });
        const listed = yield* workspaceEntries.list({ cwd });

        for (const entry of symlinkEntries) {
          expect(searched.entries).toContainEqual(expect.objectContaining(entry));
          expect(listed.entries).toContainEqual(expect.objectContaining(entry));
        }
      }),
    );

    it.effect("filters symlinked files by glob, exclusion, and multi-word queries like fff", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlink-globs-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "index-link.ts"));
        yield* fileSystem.symlink("index.ts", path.join(cwd, "src/nested-link.ts"));
        const longLink = `${"a".repeat(200)}.md`;
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, longLink));
        yield* writeTextFile(cwd, "keep.txt", "");
        yield* writeTextFile(cwd, "图.md", "");
        yield* fileSystem.symlink("图.md", path.join(cwd, "表.md"));
        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 100, kind: "file" }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );

        expect(yield* search("*.ts")).toEqual([
          "index-link.ts",
          "src/index.ts",
          "src/nested-link.ts",
        ]);
        expect(yield* search("**/nested-link.ts")).toEqual(["src/nested-link.ts"]);
        expect(yield* search("*.ts !/src/")).toEqual(["index-link.ts"]);
        expect(yield* search("*.{ts}")).toContain("index-link.ts");
        expect(yield* search("*.ts !src/nested-link.ts")).toEqual([
          "index-link.ts",
          "src/index.ts",
        ]);
        expect(yield* search("*.ts !{i,q}{n,q}{d,q}{e,q}{x,q}{-,q}{l,q}*")).toEqual([
          "src/index.ts",
          "src/nested-link.ts",
        ]);
        expect(yield* search("!*.{ts}")).toEqual(
          [longLink, "keep.txt", "图.md", "表.md"].toSorted(),
        );
        expect(yield* search("!*.{ts,md}")).toEqual(["keep.txt"]);
        // fff's `?` is one UTF-8 byte, so these three-byte names need three.
        expect(yield* search("???.md")).toEqual(["图.md", "表.md"].toSorted());
        expect(yield* search("?.md")).toEqual([]);
        expect(yield* search("link index")).toContain("index-link.ts");
        expect(yield* search("*.ts link nested")).toEqual(["src/nested-link.ts"]);
        // A backtracking regex would stall the server on this pattern against the long link.
        expect(yield* search(`${"*a".repeat(12)}*b`)).toEqual([]);
        expect(yield* search(`*${"{".repeat(20_000)}a${"}".repeat(20_000)}`)).toEqual([]);
      }),
    );

    it.effect("keeps a short bang word as text for symlinked files like fff", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlink-bang-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "wow!!.ts"));

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "!!",
          limit: 100,
          kind: "file",
        });
        expect(result.entries.map((entry) => entry.path)).toContain("wow!!.ts");
      }),
    );
  });

  describe("searchContents", () => {
    it.effect("returns content matches with file paths, line numbers, and ranges", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-search-" });
        yield* writeTextFile(
          cwd,
          "src/shapes.ts",
          "export const square = 4;\nexport const Square = 16;\nexport const squareSize = 8;\n",
        );
        yield* writeTextFile(cwd, "src/other.ts", "const circle = true;\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "Square",
          limit: 100,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches.map((match) => [match.path, match.lineNumber])).toEqual([
          ["src/shapes.ts", 1],
          ["src/shapes.ts", 2],
        ]);
        expect(result.matches[0]?.matchRanges).toEqual([{ start: 13, end: 19 }]);
        expect(result.truncated).toBe(false);
      }),
    );

    it.effect("honors case sensitivity and gitignore rules", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-ignore-", git: true });
        yield* writeTextFile(cwd, ".gitignore", "ignored.txt\n");
        yield* writeTextFile(cwd, "src/keep.ts", "square\nSquare\n");
        yield* writeTextFile(cwd, "ignored.txt", "Square\n");
        yield* writeTextFile(cwd, ".git/info/exclude", "info-excluded.txt\n");
        yield* writeTextFile(cwd, "info-excluded.txt", "Square\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "Square",
          limit: 100,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });

        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({ path: "src/keep.ts", lineNumber: 2 });
      }),
    );

    it.effect("searches an invalid regex literally without matching case", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-invalid-regex-" });
        yield* writeTextFile(cwd, "src/calls.ts", "call(Foo(bar));\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo(",
          limit: 100,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });

        expect(result.regexFallbackError).toBeDefined();
        expect(result.matches).toEqual([
          expect.objectContaining({
            path: "src/calls.ts",
            lineNumber: 1,
            matchRanges: [{ start: 5, end: 9 }],
          }),
        ]);
      }),
    );

    it.effect("serves content search once a first scan that outlasted the wait finishes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-slow-scan-" });
        yield* writeTextFile(cwd, "src/notes.ts", "const needle = 1;\n");
        // Real finders; only the initial wait and the progress it reads report a scan still running.
        let scanning = true;
        let finders = 0;
        let settle = (): Promise<unknown> => Promise.resolve();
        const workspaceEntriesLayer = Layer.effect(
          WorkspaceEntries.WorkspaceEntries,
          WorkspaceEntries.make,
        ).pipe(
          Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
          Layer.provide(
            Layer.succeed(WorkspaceSearchIndex.FileFinderCreate, (options) => {
              const created = FileFinder.create(options);
              if (!created.ok) return created;
              const finder = created.value;
              finders += 1;
              const waitForIndexReady = finder.waitForIndexReady.bind(finder);
              settle = () => waitForIndexReady(15_000);
              finder.waitForIndexReady = (timeoutMs) =>
                scanning
                  ? Promise.resolve({ ok: true, value: false })
                  : waitForIndexReady(timeoutMs);
              const getScanProgress = finder.getScanProgressAsync.bind(finder);
              finder.getScanProgressAsync = async () => {
                const progress = await getScanProgress();
                return scanning && progress.ok
                  ? {
                      ok: true,
                      value: { ...progress.value, isScanning: true, isWarmupComplete: false },
                    }
                  : progress;
              };
              return created;
            }),
          ),
        );

        const { whileScanning, afterScan } = yield* Effect.gen(function* () {
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          const searchNeedle = workspaceEntries
            .searchContents({
              cwd,
              query: "needle",
              limit: 100,
              caseSensitive: true,
              wholeWord: false,
              useRegex: false,
            })
            .pipe(
              Effect.map((result): unknown => result.matches.map((match) => match.path)),
              Effect.catchTags({
                WorkspaceSearchIndexScanTimedOut: (error) => Effect.succeed<unknown>(error._tag),
              }),
            );

          const whileScanning = yield* Effect.all([searchNeedle, searchNeedle], {
            concurrency: "unbounded",
          });
          scanning = false;
          yield* Effect.promise(() => settle());
          const afterScan = yield* searchNeedle;
          return { whileScanning, afterScan };
        }).pipe(Effect.provide(workspaceEntriesLayer));

        expect({ whileScanning, afterScan, finders }).toEqual({
          whileScanning: ["WorkspaceSearchIndexScanTimedOut", "WorkspaceSearchIndexScanTimedOut"],
          afterScan: ["src/notes.ts"],
          finders: 1,
        });
      }),
    );

    it.effect(
      "retires inactive search variants on passive refresh while keeping active ones live",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir({ prefix: "t3code-workspace-passive-retire-" });
          yield* writeTextFile(cwd, "src/notes.ts", "const needle = 1;\n");
          const rescans = { paths: 0, content: 0 };
          const destroyed = { paths: 0, content: 0 };
          const workspaceEntriesLayer = Layer.effect(
            WorkspaceEntries.WorkspaceEntries,
            WorkspaceEntries.make,
          ).pipe(
            Layer.provide(Layer.fresh(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer)),
            Layer.provide(
              Layer.succeed(WorkspaceSearchIndex.FileFinderCreate, (options) => {
                const created = FileFinder.create(options);
                if (!created.ok) return created;
                const variant = options.disableContentIndexing ? "paths" : "content";
                const finder = created.value;
                const scanFilesAsync = finder.scanFilesAsync.bind(finder);
                finder.scanFilesAsync = () => {
                  rescans[variant] += 1;
                  return scanFilesAsync();
                };
                const destroy = finder.destroy.bind(finder);
                finder.destroy = () => {
                  destroyed[variant] += 1;
                  destroy();
                };
                return created;
              }),
            ),
          );

          const observed = yield* Effect.gen(function* () {
            const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
            yield* TestClock.adjust("1 hour");
            yield* workspaceEntries.search({ cwd, query: "notes", limit: 10 });
            yield* workspaceEntries.searchContents({
              cwd,
              query: "needle",
              limit: 10,
              caseSensitive: true,
              wholeWord: false,
              useRegex: false,
            });

            // Both variants stay live inside the active window.
            yield* TestClock.adjust("65 seconds");
            yield* workspaceEntries.refresh(cwd, "passive");

            // Keep `paths` active while `content` goes past the 2-minute passive window.
            yield* workspaceEntries.search({ cwd, query: "notes", limit: 10 });
            yield* TestClock.adjust("65 seconds");
            yield* workspaceEntries.refresh(cwd, "passive");

            // Explicit refresh still refreshes a live index past the 2-minute passive window.
            yield* TestClock.adjust("3 minutes");
            yield* workspaceEntries.refresh(cwd);

            // A subsequent passive refresh retires `paths` once inactive, and later passive refreshes no-op.
            yield* workspaceEntries.refresh(cwd, "passive");
            yield* TestClock.adjust("65 seconds");
            yield* workspaceEntries.refresh(cwd, "passive");
            const beforeRebuild = {
              rescans: { ...rescans },
              destroyed: { ...destroyed },
            };

            // A retired variant rebuilds cleanly on the next search.
            yield* writeTextFile(cwd, "src/later.ts", "const needle = 2;\n");
            const rebuilt = yield* workspaceEntries.searchContents({
              cwd,
              query: "needle",
              limit: 10,
              caseSensitive: true,
              wholeWord: false,
              useRegex: false,
            });
            return {
              ...beforeRebuild,
              afterRebuild: rebuilt.matches.map((match) => match.path).toSorted(),
            };
          }).pipe(Effect.provide(Layer.provideMerge(workspaceEntriesLayer, TestClock.layer())));

          expect(observed).toEqual({
            rescans: { paths: 3, content: 1 },
            destroyed: { paths: 1, content: 1 },
            afterRebuild: ["src/later.ts", "src/notes.ts"],
          });
        }),
    );
  });

  describe("browse", () => {
    it.effect("shows dot directories in directory mode and hidden-prefix mode", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-hidden-" });
        yield* writeTextFile(cwd, ".config/settings.json", "{}");
        yield* writeTextFile(cwd, "config/settings.json", "{}");
        const cwdWithSeparator = yield* appendSeparator(cwd);

        const directoryResult = yield* workspaceEntries.browse({
          partialPath: cwdWithSeparator,
        });
        const hiddenPrefixResult = yield* workspaceEntries.browse({
          partialPath: `${cwdWithSeparator}.c`,
        });

        expect(directoryResult.entries.map((entry) => entry.name)).toEqual([".config", "config"]);
        expect(hiddenPrefixResult).toEqual({
          parentPath: cwd,
          entries: [{ name: ".config", fullPath: path.join(cwd, ".config") }],
        });
      }),
    );

    it.effect("orders directories with numeric-aware names", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-order-" });
        yield* writeTextFile(cwd, "item10/a.txt", "");
        yield* writeTextFile(cwd, "item2/a.txt", "");
        yield* writeTextFile(cwd, "item1/a.txt", "");

        const result = yield* workspaceEntries.browse({
          partialPath: yield* appendSeparator(cwd),
        });

        expect(result.entries.map((entry) => entry.name)).toEqual(["item1", "item2", "item10"]);
      }),
    );

    it.effect("lists symlinks to directories under their link path", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-symlink-" });
        const externalTarget = yield* makeTempDir({
          prefix: "t3code-workspace-browse-symlink-target-",
        });
        yield* writeTextFile(cwd, "real-dir/readme.md", "hi");
        yield* writeTextFile(cwd, "plain.txt", "hi");

        yield* fileSystem.symlink(externalTarget, path.join(cwd, "personal"));
        yield* fileSystem.symlink(path.join(cwd, "plain.txt"), path.join(cwd, "file-link"));
        yield* fileSystem.symlink(path.join(cwd, "does-not-exist"), path.join(cwd, "broken-link"));

        const result = yield* workspaceEntries.browse({
          partialPath: yield* appendSeparator(cwd),
        });

        expect(result.entries).toEqual([
          { name: "personal", fullPath: path.join(cwd, "personal") },
          { name: "real-dir", fullPath: path.join(cwd, "real-dir") },
        ]);
      }),
    );
  });
});

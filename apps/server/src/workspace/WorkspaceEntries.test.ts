// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { FileFinder } from "@ff-labs/fff-node";
import { it, afterEach, describe, expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provide(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-entries-test-",
    }),
  ),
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

const git = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    const result = yield* process.run({
      operation: "WorkspaceEntries.test.git",
      command: "git",
      cwd,
      args,
      ...(env ? { env } : {}),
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

// A promise that settles only when released, to stand in for a hung mount.
function makeHang<A>(value: A) {
  let release = () => {};
  let markCalled = () => {};
  const called = new Promise<void>((resolve) => {
    markCalled = resolve;
  });
  const promise = new Promise<A>((resolve) => {
    release = () => resolve(value);
  });
  return {
    called,
    promise,
    hang: () => {
      markCalled();
      return promise;
    },
    release: () => release(),
  };
}

// A stand-in for `Dir.close` that resolves `closed` once it is called.
function makeClose() {
  let markClosed = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const close = vi.fn(() => {
    markClosed();
    return Promise.resolve();
  });
  return { close, closed: Effect.promise(() => closed) };
}

const appendSeparator = (input: string) =>
  Effect.map(HostProcess.Platform, (platform) =>
    input.endsWith("/") || input.endsWith("\\")
      ? input
      : `${input}${platform === "win32" ? "\\" : "/"}`,
  );

it.layer(layerTest, { excludeTestServices: true })("WorkspaceEntries", (it) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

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
          entries: [{ path: "node_modules/pkg/index.js", kind: "file", ignored: true }],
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

    it.effect("hides folder links that lead back to a folder on the listed path", () =>
      // "Expand all folders" loads every folder it expands, so a link that loops would
      // keep nesting the same entries without end.
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const cwd = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "a/file.txt");
        yield* writeTextFile(cwd, "b/file.txt");
        yield* fileSystem.symlink(".", path.join(cwd, "self"));
        yield* fileSystem.symlink("..", path.join(cwd, "a/up"));
        yield* fileSystem.symlink("../b", path.join(cwd, "a/to-b"));
        yield* fileSystem.symlink("../a", path.join(cwd, "b/to-a"));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const paths = (directoryPath: string) =>
          workspaceEntries
            .list({ cwd, directoryPath })
            .pipe(Effect.map(({ entries }) => entries.map((entry) => entry.path).toSorted()));
        expect(yield* paths("")).toEqual(["a", "b"]);
        // A link into a sibling folder is fine on its own...
        expect(yield* paths("a")).toEqual(["a/file.txt", "a/to-b"]);
        // ...but once followed, the sibling's link back is hidden.
        expect(yield* paths("a/to-b")).toEqual(["a/to-b/file.txt"]);
      }),
    );

    it.effect("resolves a folder of many symlinks in bounded batches", () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const cwd = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // Shaped like a pnpm `node_modules`: one link per package into `.pnpm`.
        const directoryPath = [...Array.from({ length: 80 }, () => "nested"), "node_modules"].join(
          "/",
        );
        const packages = Array.from({ length: 200 }, (_, index) => `pkg-${index}`);
        yield* Effect.forEach(
          packages,
          (name) =>
            Effect.gen(function* () {
              yield* writeTextFile(cwd, `${directoryPath}/.pnpm/${name}/index.js`);
              yield* fileSystem.symlink(`.pnpm/${name}`, path.join(cwd, directoryPath, name));
            }),
          { concurrency: 32, discard: true },
        );
        const realpath = NodeFSP.realpath;
        let inFlight = 0;
        let maxInFlight = 0;
        vi.spyOn(NodeFSP, "realpath").mockImplementation((async (target: string) => {
          maxInFlight = Math.max(maxInFlight, ++inFlight);
          try {
            return await realpath(target);
          } finally {
            inFlight--;
          }
        }) as typeof NodeFSP.realpath);

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const { entries } = yield* workspaceEntries.list({ cwd, directoryPath });
        expect(entries.map((entry) => entry.path).toSorted()).toEqual(
          [
            `${directoryPath}/.pnpm`,
            ...packages.map((name) => `${directoryPath}/${name}`),
          ].toSorted(),
        );
        expect(entries.every((entry) => entry.kind === "directory")).toBe(true);
        expect(maxInFlight).toBeLessThanOrEqual(64);
      }),
    );

    it.effect("labels the children of wide folders exactly as git does for each child", () =>
      Effect.gen(function* () {
        // Above 1,000 children, listing first asks whether the whole folder is ignored.
        const cwd = yield* makeTempDir({ git: true });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\ndist/\n\\[id\\]/\n*.map\n:foo/\n");
        yield* Effect.forEach(
          [
            "node_modules",
            "dist",
            "[id]",
            "src",
            ...(platform !== "win32" ? [":foo"] : []),
          ].flatMap((directory) =>
            Array.from({ length: 1001 }, (_, index) => `${directory}/pkg-${index}.js`),
          ),
          (relativePath) => writeTextFile(cwd, relativePath),
          { concurrency: 32, discard: true },
        );
        for (const relativePath of [
          "dist/kept.js",
          "dist/vendored/index.js",
          "i/page.tsx",
          "[id]/page.tsx",
          "src/bundle.map",
        ]) {
          yield* writeTextFile(cwd, relativePath);
        }
        yield* git(cwd, ["add", "-f", "dist/kept.js", "dist/vendored/index.js", "i/page.tsx"]);
        if (platform !== "win32") {
          yield* fileSystem.symlink(path.join(cwd, "src"), path.join(cwd, "node_modules/link"));
        }

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        for (const { directoryPath, ignored, except } of [
          { directoryPath: "node_modules", ignored: true, except: [] },
          { directoryPath: "dist", ignored: true, except: ["dist/kept.js", "dist/vendored"] },
          // git reads `[id]/page.tsx` as a pathspec, which matches the tracked `i/page.tsx`.
          { directoryPath: "[id]", ignored: true, except: ["[id]/page.tsx"] },
          { directoryPath: "src", ignored: false, except: ["src/bundle.map"] },
          ...(platform !== "win32"
            ? [
                // git refuses to classify paths beyond a symlink, so nothing there is labelled.
                { directoryPath: "node_modules/link", ignored: false, except: [] },
                // Git reads ./:foo literally, so :foo/ in .gitignore labels the whole folder.
                { directoryPath: ":foo", ignored: true, except: [] },
              ]
            : []),
        ]) {
          const { entries } = yield* workspaceEntries.list({ cwd, directoryPath });
          expect(entries.length, directoryPath).toBeGreaterThan(1000);
          expect(
            entries
              .filter((entry) => (entry.ignored === true) !== ignored)
              .map((entry) => entry.path)
              .toSorted(),
            directoryPath,
          ).toEqual(except);
        }
      }),
    );

    it.effect("lists a host folder and its parent, each from its own root", () =>
      Effect.gen(function* () {
        const parent = yield* makeTempDir();
        const path = yield* Path.Path;
        yield* writeTextFile(parent, "linked/notes.md");
        yield* writeTextFile(parent, "sibling/readme.md");
        const linked = path.join(parent, "linked");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        expect(yield* workspaceEntries.list({ cwd: linked, directoryPath: "" })).toEqual({
          entries: [{ path: "notes.md", kind: "file" }],
          truncated: false,
        });
        const up = yield* workspaceEntries.list({ cwd: parent, directoryPath: "" });
        expect(up.entries.map((entry) => entry.path).toSorted()).toEqual(["linked", "sibling"]);
        const escape = yield* workspaceEntries
          .list({ cwd: linked, directoryPath: "../sibling" })
          .pipe(Effect.flip);
        expect(escape._tag).toBe("WorkspaceEntriesReadDirectoryError");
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

    it.effect("finds ignored files that sort past the listing limit", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, ".gitignore", "*.secret\n");
        for (let index = 1; index <= 205; index += 1) {
          yield* writeTextFile(cwd, `file-${String(index).padStart(3, "0")}.secret`, "s");
        }

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const listed = yield* workspaceEntries.listIgnoredFiles({ cwd, query: "file-205" });
        expect(listed.files).toContainEqual({ path: "file-205.secret", byteLength: 1 });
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

        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10 }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path)),
          );

        for (const query of ["game/[i", "game/[id]"]) {
          expect(yield* search(query)).toContain("src/app/game/[id]/index.tsx");
        }
        expect(yield* search("foo{bar}.ts")).toContain("src/foo{bar}.ts");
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

    it.effect("excludes tracked paths that match ignore rules", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({
          prefix: "t3code-workspace-tracked-gitignore-",
          git: true,
        });
        yield* writeTextFile(cwd, ".convex/local-storage/data.json", "{}");
        yield* writeTextFile(cwd, "src/keep.ts", "export {};");
        yield* git(cwd, ["add", ".convex/local-storage/data.json", "src/keep.ts"]);
        yield* writeTextFile(cwd, ".gitignore", ".convex/\n");

        const result = yield* searchWorkspaceEntries({ cwd, query: "", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain("src");
        expect(paths).toContain("src/keep.ts");
        expect(paths.some((entryPath) => entryPath.startsWith(".convex/"))).toBe(false);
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
    it.effect("skips symlinks that ignore rules hide or that leave the workspace", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlinks-", git: true });
        const outside = yield* makeTempDir({ prefix: "t3code-workspace-symlinks-outside-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* writeTextFile(cwd, ".ignore", "custom-link\n");
        yield* fileSystem.symlink("src", path.join(cwd, "custom-link"));
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "tracked-link.ts"));
        yield* fileSystem.symlink("src", path.join(cwd, "ignored-link"));
        yield* fileSystem.symlink("src", path.join(cwd, "kept-link"));
        yield* fileSystem.symlink(outside, path.join(cwd, "outside-link"));
        yield* git(cwd, ["add", "tracked-link.ts"]);
        yield* writeTextFile(cwd, ".gitignore", "tracked-link.ts\nignored-link\n");
        // A submodule path makes `git check-ignore` refuse the whole batch without --no-index.
        const submodule = path.join(cwd, "vendor/sub");
        yield* writeTextFile(submodule, "a.ts", "export {};");
        yield* git(submodule, ["init"]);
        yield* git(submodule, ["add", "a.ts"]);
        yield* git(submodule, [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "-m",
          "init",
        ]);
        yield* git(cwd, ["add", "vendor/sub"]);
        yield* fileSystem.symlink("a.ts", path.join(submodule, "sublink.ts"));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const searched = yield* searchWorkspaceEntries({ cwd, query: "link", limit: 100 });
        const listed = yield* workspaceEntries.list({ cwd });

        for (const entries of [searched.entries, listed.entries]) {
          const paths = entries.map((entry) => entry.path);
          expect(paths).toContain("kept-link");
          expect(paths).toContain("vendor/sub/sublink.ts");
          expect(paths).not.toContain("custom-link");
          expect(paths).not.toContain("tracked-link.ts");
          expect(paths).not.toContain("ignored-link");
          expect(paths).not.toContain("outside-link");
        }
      }),
    );
    it.effect("lets the nearest .ignore rule decide a symlink, ahead of git's rules", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlinks-", git: true });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, ".gitignore", "*keep*\n");
        yield* writeTextFile(cwd, ".ignore", "!*keep*\n*hide*\n");
        yield* writeTextFile(cwd, "sub/.ignore", "!*hide*\n");
        yield* writeTextFile(cwd, "keep-real.ts", "export {};");
        yield* writeTextFile(cwd, "sub/hide-real.ts", "export {};");
        yield* fileSystem.symlink("keep-real.ts", path.join(cwd, "keep-link.ts"));
        yield* fileSystem.symlink("hide-real.ts", path.join(cwd, "sub/hide-link.ts"));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const searched = yield* searchWorkspaceEntries({ cwd, query: "link", limit: 100 });
        const listed = yield* workspaceEntries.list({ cwd });

        for (const entries of [searched.entries, listed.entries]) {
          const paths = entries.map((entry) => entry.path);
          expect(paths).toContain("sub/hide-link.ts");
          expect(paths).toContain("keep-link.ts");
        }
        // The real files are shown or hidden by the same rules.
        const listedPaths = listed.entries.map((entry) => entry.path);
        expect(listedPaths).toContain("sub/hide-real.ts");
        expect(listedPaths).toContain("keep-real.ts");
      }),
    );
    it.effect("matches .ignore rules against whole names and treats folder links as links", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlinks-", git: true });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* writeTextFile(cwd, ".gitignore", "blink\n");
        // `!link` must not re-include `blink`, and `folder-link/` does not apply to a link.
        yield* writeTextFile(cwd, ".ignore", "!link\nfolder-link/\n");
        yield* fileSystem.symlink("src", path.join(cwd, "blink"));
        yield* fileSystem.symlink("src", path.join(cwd, "folder-link"));
        yield* writeTextFile(cwd, "sub/blink", "regular");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const searched = yield* searchWorkspaceEntries({ cwd, query: "link", limit: 100 });
        const listed = yield* workspaceEntries.list({ cwd });

        for (const entries of [searched.entries, listed.entries]) {
          const paths = entries.map((entry) => entry.path);
          expect(paths).not.toContain("blink");
          expect(paths).not.toContain("sub/blink");
          expect(paths).toContain("folder-link");
        }
      }),
    );
    it.effect("finds a path inside a gitignored nested git worktree only by its exact path", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-worktree-", git: true });
        const env = {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        };
        yield* writeTextFile(cwd, ".gitignore", ".worktrees/\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "init"], env);
        yield* git(cwd, ["worktree", "add", "-b", "x", ".worktrees/x"]);
        yield* writeTextFile(cwd, ".worktrees/x/src/foo.py", "print(1)");
        const expected = [".worktrees/x/src/foo.py"];
        // Windows file names cannot contain a newline.
        if ((yield* HostProcess.Platform) !== "win32") {
          yield* git(cwd, ["worktree", "add", "--detach", ".worktrees/line\nname"]);
          yield* writeTextFile(cwd, ".worktrees/line\nname/src/foo.py", "print(2)");
          expected.unshift(".worktrees/line\nname/src/foo.py");
        }

        const exact = yield* searchWorkspaceEntries({
          cwd,
          query: "src/foo.py",
          limit: 25,
          kind: "file",
        });
        expect(exact.entries.toSorted((a, b) => (a.path < b.path ? -1 : 1))).toEqual(
          expected.map((path) => ({ path, kind: "file" })),
        );

        const partial = yield* searchWorkspaceEntries({ cwd, query: "src/fo", limit: 25 });
        for (const path of expected) {
          expect(partial.entries.map((entry) => entry.path)).not.toContain(path);
        }
      }),
    );

    it.effect("releases an index nobody searched within the idle timeout on refresh", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-idle-refresh-" });
        yield* writeTextFile(cwd, "src/index.ts");
        let rescans = 0;
        let destroyed = 0;
        const createFinder = FileFinder.create.bind(FileFinder);
        vi.spyOn(FileFinder, "create").mockImplementation((options) => {
          const created = createFinder(options);
          if (created.ok) {
            const finder = created.value;
            const scanFilesAsync = finder.scanFilesAsync.bind(finder);
            finder.scanFilesAsync = () => {
              rescans += 1;
              return scanFilesAsync();
            };
            const destroy = finder.destroy.bind(finder);
            finder.destroy = () => {
              destroyed += 1;
              destroy();
            };
          }
          return created;
        });
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        yield* TestClock.adjust("1 hour");
        yield* searchWorkspaceEntries({ cwd, query: "index", limit: 10 });

        for (let run = 0; run < 3; run++) {
          yield* TestClock.adjust("6 minutes");
          yield* workspaceEntries.refresh(cwd, "passive");
          yield* workspaceEntries.refresh(cwd, "passive");
        }

        expect({ rescans, destroyed }).toEqual({ rescans: 2, destroyed: 1 });
      }).pipe(Effect.provide(TestClock.layer())),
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

    it.effect("finds later whole-word matches in a file after rejected raw matches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-late-whole-word-" });
        yield* writeTextFile(cwd, "src/words.ts", `${"afoo\n".repeat(10)}foo\n`);

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo",
          limit: 1,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches).toEqual([
          expect.objectContaining({
            path: "src/words.ts",
            lineNumber: 11,
            matchRanges: [{ start: 0, end: 3 }],
          }),
        ]);
      }),
    );

    it.effect("treats astral-plane letters as whole word characters", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-astral-word-" });
        yield* writeTextFile(cwd, "src/words.ts", "𐐀foo foo foo𐐀\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo",
          limit: 100,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches).toEqual([
          expect.objectContaining({
            path: "src/words.ts",
            lineNumber: 1,
            matchRanges: [{ start: 6, end: 9 }],
          }),
        ]);
      }),
    );

    it.effect("matches punctuation-edged whole-word queries including adjacent occurrences", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-punctuation-" });
        yield* writeTextFile(cwd, "src/words.ts", "-foo- -foo- -foo-\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "-foo-",
          limit: 100,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({
          path: "src/words.ts",
          lineNumber: 1,
          matchRanges: [
            { start: 0, end: 5 },
            { start: 6, end: 11 },
            { start: 12, end: 17 },
          ],
        });
      }),
    );

    it.effect("caps matches per file so one dense file cannot fill the page", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-per-file-cap-" });
        yield* writeTextFile(cwd, "src/dense.ts", "needle\n".repeat(300));
        yield* writeTextFile(cwd, "src/other.ts", "needle\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "needle",
          limit: 500,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });

        const byPath = new Map<string, number>();
        for (const match of result.matches) {
          byPath.set(match.path, (byPath.get(match.path) ?? 0) + 1);
        }
        expect(byPath.get("src/dense.ts")).toBe(100);
        expect(byPath.get("src/other.ts")).toBe(1);
      }),
    );

    it.effect("preserves regex escapes during case-insensitive searches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-regex-" });
        yield* writeTextFile(cwd, "src/shapes.ts", "Square\nsquare\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "\\SQUARE",
          limit: 100,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });

        expect(result.matches.map((match) => match.lineNumber)).toEqual([1, 2]);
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

    it.effect("maps multi-byte lines to string-indexed ranges", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-multibyte-" });
        yield* writeTextFile(cwd, "src/notes.ts", 'const label = "héllo wörld";\n');

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "wörld",
          limit: 100,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });

        expect(result.matches).toHaveLength(1);
        const match = result.matches[0]!;
        const range = match.matchRanges[0]!;
        expect(match.lineContent.slice(range.start, range.end)).toBe("wörld");
      }),
    );

    it.effect("keeps matches past the truncated part of a long line", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-long-line-" });
        yield* writeTextFile(cwd, "dist/app.min.js", `${"x".repeat(600)} needleSuffix\n`);

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const search = (wholeWord: boolean) =>
          workspaceEntries.searchContents({
            cwd,
            query: "needle",
            limit: 100,
            caseSensitive: true,
            wholeWord,
            useRegex: false,
          });

        expect((yield* search(false)).matches).toEqual([
          expect.objectContaining({ path: "dist/app.min.js", lineNumber: 1 }),
        ]);
        expect((yield* search(true)).matches).toEqual([]);
      }),
    );

    it.effect("keeps answering from the live index when a refresh outlasts the scan wait", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-refresh-" });
        yield* writeTextFile(cwd, "src/notes.ts", "const needle = 1;\n");
        let scansOutlastWait = false;
        const waiting = Promise.withResolvers<void>();
        const finishWait = Promise.withResolvers<void>();
        let finders = 0;
        let rescans = 0;
        const createFinder = FileFinder.create.bind(FileFinder);
        vi.spyOn(FileFinder, "create").mockImplementation((options) => {
          const created = createFinder(options);
          if (created.ok) {
            const finder = created.value;
            finders += 1;
            // The synchronous rescan and grep wait on fff's picker lock on the event loop.
            finder.scanFiles = () => {
              throw new Error("refresh must not rescan on the JS thread");
            };
            finder.grep = () => {
              throw new Error("search must not grep on the JS thread");
            };
            const scanFilesAsync = finder.scanFilesAsync.bind(finder);
            finder.scanFilesAsync = () => {
              rescans += 1;
              return scanFilesAsync();
            };
            const waitForIndexReady = finder.waitForIndexReady.bind(finder);
            finder.waitForIndexReady = async (timeoutMs) => {
              if (!scansOutlastWait) return waitForIndexReady(timeoutMs);
              waiting.resolve();
              await finishWait.promise;
              return { ok: true, value: false };
            };
            const getScanProgressAsync = finder.getScanProgressAsync.bind(finder);
            finder.getScanProgressAsync = () =>
              scansOutlastWait
                ? Promise.resolve({
                    ok: true,
                    value: {
                      isScanning: true,
                      scannedFilesCount: 0,
                      isWatcherReady: false,
                      isWarmupComplete: false,
                    },
                  })
                : getScanProgressAsync();
          }
          return created;
        });
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const searchNeedle = workspaceEntries.searchContents({
          cwd,
          query: "needle",
          limit: 100,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });
        yield* searchNeedle;

        scansOutlastWait = true;
        const refresh = yield* workspaceEntries.refresh(cwd).pipe(Effect.forkChild);
        yield* Effect.promise(() => waiting.promise);
        yield* workspaceEntries.refresh(cwd, "passive");
        finishWait.resolve();
        yield* Fiber.join(refresh);
        yield* TestClock.adjust("2 minutes");
        yield* workspaceEntries.refresh(cwd, "passive");
        scansOutlastWait = false;
        const result = yield* searchNeedle;

        expect(result.matches.map((match) => match.path)).toEqual(["src/notes.ts"]);
        // The second search ran on the rescanned live finder, not a rebuild.
        expect({ finders, rescans }).toEqual({ finders: 1, rescans: 1 });
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("serves content search once a first scan that outlasted the wait finishes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-slow-scan-" });
        yield* writeTextFile(cwd, "src/notes.ts", "const needle = 1;\n");
        // Real finders; only the initial wait and the progress it reads report a scan still running.
        let scanning = true;
        let finders = 0;
        let settle = (): Promise<unknown> => Promise.resolve();
        const createFinder = FileFinder.create.bind(FileFinder);
        vi.spyOn(FileFinder, "create").mockImplementation((options) => {
          const created = createFinder(options);
          if (!created.ok) return created;
          const finder = created.value;
          finders += 1;
          const waitForIndexReady = finder.waitForIndexReady.bind(finder);
          settle = () => waitForIndexReady(15_000);
          finder.waitForIndexReady = (timeoutMs) =>
            scanning ? Promise.resolve({ ok: true, value: false }) : waitForIndexReady(timeoutMs);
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
        });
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

        expect({ whileScanning, afterScan, finders }).toEqual({
          whileScanning: ["WorkspaceSearchIndexScanTimedOut", "WorkspaceSearchIndexScanTimedOut"],
          afterScan: ["src/notes.ts"],
          finders: 1,
        });
      }),
    );
  });

  describe("createDirectory", () => {
    it.effect("creates one folder in the selected relative directory and browses it", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir();
        const parentPath = path.join(cwd, "parent");
        yield* fileSystem.makeDirectory(parentPath);

        const created = yield* entries
          .createDirectory({
            parentPath: "./parent",
            cwd: "~",
            name: " My folder",
          })
          .pipe(Effect.provideService(HostProcess.HomeDirectory, cwd));

        expect(created).toEqual({ name: "My folder", path: path.join(parentPath, "My folder") });
        const listing = yield* entries.browse({ partialPath: yield* appendSeparator(parentPath) });
        expect(listing.entries).toEqual([{ name: created.name, fullPath: created.path }]);
      }),
    );

    it.effect("fails if the target is already a file or directory", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentPath = yield* makeTempDir();
        yield* fileSystem.makeDirectory(path.join(parentPath, "folder"));
        yield* writeTextFile(parentPath, "file", "keep");

        for (const name of ["folder", "file"]) {
          const error = yield* entries.createDirectory({ parentPath, name }).pipe(Effect.flip);
          expect(error).toMatchObject({ failure: "already_exists" });
        }
        expect(yield* fileSystem.readFileString(path.join(parentPath, "file"))).toBe("keep");
      }),
    );

    it.effect("requires an existing directory parent without creating missing ancestors", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir();
        yield* writeTextFile(cwd, "file", "");

        for (const parentPath of ["missing", "file", "file/child"]) {
          const error = yield* entries
            .createDirectory({ parentPath: path.join(cwd, parentPath), name: "new" })
            .pipe(Effect.flip);
          expect(error).toMatchObject({ failure: "parent_missing" });
        }
        expect(yield* fileSystem.exists(path.join(cwd, "missing"))).toBe(false);
      }),
    );

    it.effect("uses a directory symlink as a parent and reports a broken link as missing", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeTempDir();
        const target = path.join(root, "target");
        const parentPath = path.join(root, "link");
        const brokenLink = path.join(root, "broken");
        yield* fileSystem.makeDirectory(target);
        yield* fileSystem.symlink(target, parentPath);
        yield* fileSystem.symlink(path.join(root, "missing"), brokenLink);

        const created = yield* entries.createDirectory({ parentPath, name: "new" });
        expect(created.path).toBe(path.join(parentPath, "new"));
        expect((yield* fileSystem.stat(path.join(target, "new"))).type).toBe("Directory");
        const error = yield* entries
          .createDirectory({ parentPath: brokenLink, name: "new" })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ failure: "parent_missing" });
      }),
    );

    it.effect("rejects a directory parent whose canonical path is a network share", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const parentPath = yield* makeTempDir();
        vi.spyOn(NodeFSP, "realpath").mockResolvedValue("//server/share");

        const error = yield* entries.createDirectory({ parentPath, name: "new" }).pipe(Effect.flip);

        expect(error).toMatchObject({ failure: "create_directory_failed" });
        expect(yield* fileSystem.readDirectory(parentPath)).toEqual([]);
      }),
    );

    it.effect("rejects a UNC target behind an ancestor symlink before following it", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeTempDir();
        const link = path.join(root, "link");
        yield* fileSystem.symlink("network", link);
        yield* fileSystem.symlink(String.raw`\\server\share`, path.join(root, "network"));
        const stat = vi.spyOn(NodeFSP, "stat");
        const realpath = vi.spyOn(NodeFSP, "realpath");
        const parentPath = path.join(link, "child");

        const error = yield* entries.createDirectory({ parentPath, name: "new" }).pipe(Effect.flip);

        expect(error).toMatchObject({ failure: "create_directory_failed" });
        expect(stat).not.toHaveBeenCalled();
        expect(realpath).not.toHaveBeenCalled();
      }),
    );

    it.effect("creates in the canonical parent even if its symlink is retargeted", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeTempDir();
        const target = path.join(root, "target");
        const other = path.join(root, "other");
        const parentPath = path.join(root, "link");
        yield* fileSystem.makeDirectory(target);
        yield* fileSystem.makeDirectory(other);
        yield* fileSystem.symlink(target, parentPath);
        const canonicalParent = yield* fileSystem.realPath(parentPath);
        vi.spyOn(NodeFSP, "realpath").mockImplementationOnce(async () => {
          await NodeFSP.unlink(parentPath);
          await NodeFSP.symlink(other, parentPath);
          return canonicalParent;
        });

        yield* entries.createDirectory({ parentPath, name: "new" });

        expect(yield* fileSystem.readDirectory(target)).toEqual(["new"]);
        expect(yield* fileSystem.readDirectory(other)).toEqual([]);
      }),
    );

    it.effect("rejects invalid path components and Windows-only reserved names", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const parentPath = yield* makeTempDir();
        for (const name of [" ", ".", "..", "one/two", "one\\two", "one\0two"]) {
          const error = yield* entries.createDirectory({ parentPath, name }).pipe(Effect.flip);
          expect(error).toMatchObject({ failure: "invalid_directory_name" });
        }
        for (const name of [
          "one:two",
          "one\ttwo",
          "one\u001ftwo",
          "trailing.",
          "trailing ",
          "CON",
          "PRN.txt",
          "Com9.log",
          "lpt1",
        ]) {
          const error = yield* entries
            .createDirectory({ parentPath, name })
            .pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.flip);
          expect(error).toMatchObject({ failure: "invalid_directory_name" });
        }

        const valid = yield* entries
          .createDirectory({ parentPath, name: "two words" })
          .pipe(Effect.provideService(HostProcess.Platform, "win32"));
        expect(valid.name).toBe("two words");
      }),
    );

    it.effect.each(["lstat", "realpath", "mkdir"] as const)(
      "returns a typed timeout while %s is stalled",
      (method) =>
        Effect.gen(function* () {
          const entries = yield* WorkspaceEntries.WorkspaceEntries;
          const parentPath = yield* makeTempDir();
          const hang = makeHang(undefined);
          if (method === "lstat") {
            const stat = yield* Effect.promise(() => NodeFSP.lstat(parentPath));
            vi.spyOn(NodeFSP, "lstat").mockImplementationOnce(() => hang.hang().then(() => stat));
          } else if (method === "realpath") {
            vi.spyOn(NodeFSP, "realpath").mockImplementationOnce(() =>
              hang.hang().then(() => parentPath),
            );
          } else {
            vi.spyOn(NodeFSP, "mkdir").mockImplementationOnce(hang.hang);
          }

          yield* Effect.gen(function* () {
            const create = yield* Effect.forkChild(
              entries
                .createDirectory({ parentPath, name: "new" })
                .pipe(Effect.flip, Effect.timeoutOption("6 seconds")),
            );
            yield* Effect.promise(() => hang.called);
            yield* TestClock.adjust("6 seconds");
            expect(yield* Fiber.join(create)).toMatchObject({
              _tag: "Some",
              value: {
                _tag: "WorkspaceEntriesCreateDirectoryFailedError",
                failure: "create_directory_failed",
                cause: { reason: { _tag: "TimedOut" } },
              },
            });
          }).pipe(Effect.provide(TestClock.layer()), Effect.ensuring(Effect.sync(hang.release)));
        }),
    );

    it.effect("rejects unsupported path styles and unanchored explicit relative paths", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const windows = yield* entries
          .createDirectory({ parentPath: "C:\\Code", name: "new" })
          .pipe(Effect.provideService(HostProcess.Platform, "darwin"), Effect.flip);
        const share = yield* entries
          .createDirectory({ parentPath: "//server/share", name: "new" })
          .pipe(Effect.flip);
        const relativeShare = yield* entries
          .createDirectory({ parentPath: "./Code", name: "new", cwd: "//server/share" })
          .pipe(Effect.flip);
        const relative = yield* entries
          .createDirectory({ parentPath: "./Code", name: "new" })
          .pipe(Effect.flip);
        const bare = yield* entries
          .createDirectory({ parentPath: "dev", name: "new" })
          .pipe(Effect.flip);
        const relativeCwd = yield* entries
          .createDirectory({ parentPath: "./Code", cwd: "dev", name: "new" })
          .pipe(Effect.flip);

        expect(windows).toMatchObject({
          _tag: "WorkspaceEntriesWindowsPathUnsupportedError",
          platform: "darwin",
        });
        expect(share).toMatchObject({ failure: "create_directory_failed" });
        expect(relativeShare).toMatchObject({ failure: "create_directory_failed" });
        expect(relative).toMatchObject({ _tag: "WorkspaceEntriesCurrentProjectRequiredError" });
        expect(bare).toMatchObject({ failure: "create_directory_failed" });
        expect(relativeCwd).toMatchObject({ failure: "create_directory_failed" });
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

    it.effect("lists numbered folders in natural order", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-natural-" });
        for (const name of ["app10", "app2", "app1"]) {
          yield* writeTextFile(cwd, `${name}/README.md`, "");
        }

        const result = yield* workspaceEntries.browse({
          partialPath: yield* appendSeparator(cwd),
        });

        expect(result.entries.map((entry) => entry.name)).toEqual(["app1", "app2", "app10"]);
      }),
    );

    it.effect("marks only a missing directory as missing when browsing fails", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-missing-" });
        yield* writeTextFile(cwd, "file.txt", "");

        const missing = yield* workspaceEntries
          .browse({ partialPath: `${path.join(cwd, "absent", "nested")}${path.sep}` })
          .pipe(Effect.flip);
        const underFile = yield* workspaceEntries
          .browse({ partialPath: `${path.join(cwd, "file.txt")}${path.sep}` })
          .pipe(Effect.flip);

        expect(missing).toMatchObject({
          _tag: "WorkspaceEntriesReadDirectoryError",
          pathMissing: true,
        });
        expect(underFile).toMatchObject({
          _tag: "WorkspaceEntriesReadDirectoryError",
          pathMissing: false,
        });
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

    it.effect("fails a read of an unresponsive folder after a timeout, sharing one read", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-hung-" });
        const partialPath = yield* appendSeparator(cwd);
        const read = makeHang<Awaited<ReturnType<typeof NodeFSP.readdir>>>([]);
        const readdir = vi.mocked(NodeFSP.readdir);
        readdir.mockClear();
        readdir.mockImplementationOnce(read.hang as unknown as typeof NodeFSP.readdir);

        yield* Effect.gen(function* () {
          const first = yield* Effect.forkChild(
            workspaceEntries.browse({ partialPath }).pipe(Effect.flip),
          );
          const second = yield* Effect.forkChild(
            workspaceEntries.browse({ partialPath }).pipe(Effect.flip),
          );
          yield* Effect.promise(() => read.called);
          yield* TestClock.adjust("5 seconds");

          for (const error of [yield* Fiber.join(first), yield* Fiber.join(second)]) {
            expect(error).toMatchObject({
              _tag: "WorkspaceEntriesReadDirectoryError",
              parentPath: cwd,
              pathMissing: false,
              cause: { reason: { _tag: "TimedOut" } },
            });
          }
          expect(readdir).toHaveBeenCalledTimes(1);
        }).pipe(Effect.provide(TestClock.layer()), Effect.ensuring(Effect.sync(read.release)));
      }),
    );
    it.effect("shares a queued browse read while all slots are busy", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const cwd = yield* makeTempDir();
        const partialPath = yield* appendSeparator(cwd);
        const cancelledPath = yield* appendSeparator(yield* makeTempDir());
        const stats = yield* Effect.promise(() => NodeFSP.stat(cwd));
        const first = makeHang(stats);
        const second = makeHang(stats);
        const third = makeHang(stats);
        vi.spyOn(NodeFSP, "stat")
          .mockImplementationOnce(first.hang)
          .mockImplementationOnce(second.hang)
          .mockImplementationOnce(third.hang);
        const readdir = vi.mocked(NodeFSP.readdir);
        readdir.mockClear();
        const places = workspaceEntries.places.pipe(
          Effect.provideService(HostProcess.HomeDirectory, cwd),
          Effect.provideService(HostProcess.Platform, "linux"),
        );

        yield* Effect.gen(function* () {
          const firstPlaces = yield* Effect.forkChild(places);
          yield* Effect.promise(() => Promise.all([first.called, second.called]));
          const secondPlaces = yield* Effect.forkChild(places);
          yield* Effect.promise(() => third.called);

          const cancelled = yield* Effect.forkChild(
            workspaceEntries.browse({ partialPath: cancelledPath }),
            { startImmediately: true },
          );
          const firstBrowse = yield* Effect.forkChild(workspaceEntries.browse({ partialPath }), {
            startImmediately: true,
          });
          const secondBrowse = yield* Effect.forkChild(workspaceEntries.browse({ partialPath }), {
            startImmediately: true,
          });
          yield* Fiber.interrupt(cancelled);
          expect(readdir).not.toHaveBeenCalled();

          first.release();
          expect(yield* Fiber.join(firstBrowse)).toMatchObject({ entries: [] });
          expect(yield* Fiber.join(secondBrowse)).toMatchObject({ entries: [] });
          expect(readdir).toHaveBeenCalledTimes(1);

          second.release();
          third.release();
          yield* Fiber.join(firstPlaces);
          yield* Fiber.join(secondPlaces);
        }).pipe(
          Effect.provide(TestClock.layer()),
          Effect.ensuring(
            Effect.sync(() => {
              first.release();
              second.release();
              third.release();
            }),
          ),
        );
      }),
    );

    it.effect("bounds stalled browse reads while callers can still join an existing read", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const firstPath = yield* appendSeparator(yield* makeTempDir());
        const secondPath = yield* appendSeparator(yield* makeTempDir());
        const availablePath = yield* appendSeparator(yield* makeTempDir());
        const first = makeHang<Awaited<ReturnType<typeof NodeFSP.readdir>>>([]);
        const second = makeHang<Awaited<ReturnType<typeof NodeFSP.readdir>>>([]);
        const readdir = vi.mocked(NodeFSP.readdir);
        readdir.mockClear();
        readdir
          .mockImplementationOnce(first.hang as unknown as typeof NodeFSP.readdir)
          .mockImplementationOnce(second.hang as unknown as typeof NodeFSP.readdir);
        const browse = (partialPath: string) => workspaceEntries.browse({ partialPath });

        yield* Effect.gen(function* () {
          const firstCaller = yield* Effect.forkChild(browse(firstPath).pipe(Effect.flip));
          yield* Effect.promise(() => first.called);
          const secondCaller = yield* Effect.forkChild(browse(secondPath).pipe(Effect.flip));
          yield* Effect.promise(() => second.called);
          yield* TestClock.adjust("5 seconds");

          for (const caller of [firstCaller, secondCaller]) {
            expect(yield* Fiber.join(caller)).toMatchObject({
              _tag: "WorkspaceEntriesReadDirectoryError",
              cause: { reason: { _tag: "TimedOut" } },
            });
          }
          expect(yield* browse(availablePath).pipe(Effect.flip)).toMatchObject({
            _tag: "WorkspaceEntriesReadDirectoryError",
            cause: { reason: { _tag: "TimedOut" } },
          });

          const joinedCaller = yield* Effect.forkChild(browse(firstPath));
          yield* TestClock.adjust(0);
          first.release();
          expect(yield* Fiber.join(joinedCaller)).toMatchObject({ entries: [] });
          expect(readdir).toHaveBeenCalledTimes(2);

          expect(yield* browse(availablePath)).toMatchObject({ entries: [] });
          expect(readdir).toHaveBeenCalledTimes(3);
        }).pipe(
          Effect.provide(TestClock.layer()),
          Effect.ensuring(
            Effect.sync(() => {
              first.release();
              second.release();
            }),
          ),
        );
      }),
    );

    it.effect("keeps a slot for folder reads while link stats stall across browse requests", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const target = yield* makeTempDir();
        const linked = [yield* makeTempDir(), yield* makeTempDir()];
        for (const folder of linked) {
          yield* fileSystem.symlink(target, path.join(folder, "first-link"));
          yield* fileSystem.symlink(target, path.join(folder, "second-link"));
        }
        const healthy = yield* makeTempDir();
        yield* writeTextFile(healthy, "child/readme.md", "hi");
        const stats = yield* Effect.promise(() => NodeFSP.stat(target));
        const linkStat = makeHang(stats);
        const actualStat = NodeFSP.stat;
        const stat = vi
          .spyOn(NodeFSP, "stat")
          .mockImplementation(((statPath: string, options?: unknown) =>
            linked.some((folder) => statPath.startsWith(folder))
              ? linkStat.hang()
              : actualStat(statPath, options as never)) as typeof NodeFSP.stat);
        const browse = (folder: string) =>
          appendSeparator(folder).pipe(
            Effect.flatMap((partialPath) => workspaceEntries.browse({ partialPath })),
          );

        yield* Effect.gen(function* () {
          const first = yield* Effect.forkChild(browse(linked[0]!));
          yield* Effect.promise(() => linkStat.called);
          yield* TestClock.adjust("1 second");
          expect(yield* Fiber.join(first)).toMatchObject({ entries: [] });

          // Both of the first request's stats are still stalled: a second request skips its links
          // rather than taking the last shared slot.
          expect(yield* browse(linked[1]!)).toMatchObject({ entries: [] });
          expect(stat).toHaveBeenCalledTimes(2);
          expect(yield* browse(healthy)).toMatchObject({
            entries: [{ name: "child", fullPath: path.join(healthy, "child") }],
          });
        }).pipe(Effect.provide(TestClock.layer()), Effect.ensuring(Effect.sync(linkStat.release)));
      }),
    );

    it.effect("cancels a queued link stat that times out before a shared slot frees up", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentPath = yield* makeTempDir();
        const target = yield* makeTempDir();
        const linked = yield* makeTempDir();
        yield* fileSystem.symlink(target, path.join(linked, "first-link"));
        yield* fileSystem.symlink(target, path.join(linked, "second-link"));
        const stats = yield* Effect.promise(() => NodeFSP.stat(target));
        const mkdirHang = makeHang(undefined);
        const realpathHang = makeHang(parentPath);
        const linkStat = makeHang(stats);
        const actualStat = NodeFSP.stat;
        const stat = vi
          .spyOn(NodeFSP, "stat")
          .mockImplementation(((statPath: string, options?: unknown) =>
            statPath.startsWith(linked)
              ? linkStat.hang()
              : actualStat(statPath, options as never)) as typeof NodeFSP.stat);
        vi.spyOn(NodeFSP, "mkdir").mockImplementationOnce(
          mkdirHang.hang as unknown as typeof NodeFSP.mkdir,
        );

        yield* Effect.gen(function* () {
          const firstCreate = yield* Effect.forkChild(
            workspaceEntries.createDirectory({ parentPath, name: "first" }).pipe(Effect.exit),
          );
          yield* Effect.promise(() => mkdirHang.called);
          vi.spyOn(NodeFSP, "realpath").mockImplementationOnce(realpathHang.hang);
          const secondCreate = yield* Effect.forkChild(
            workspaceEntries.createDirectory({ parentPath, name: "second" }).pipe(Effect.exit),
          );
          yield* Effect.promise(() => realpathHang.called);

          // Two shared slots are busy with mkdir/realpath. Browse uses the third slot for readdir,
          // starts one link stat on the third slot, and queues the second link stat in the shared pool.
          const browsing = yield* Effect.forkChild(
            appendSeparator(linked).pipe(
              Effect.flatMap((partialPath) => workspaceEntries.browse({ partialPath })),
            ),
          );
          yield* Effect.promise(() => linkStat.called);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 second");
          expect(yield* Fiber.join(browsing)).toMatchObject({ entries: [] });

          // Releasing the two shared slots must not launch the timed-out queued link stat.
          mkdirHang.release();
          realpathHang.release();
          yield* Fiber.join(firstCreate);
          yield* Fiber.join(secondCreate);
          expect(stat).toHaveBeenCalledTimes(1);
        }).pipe(
          Effect.provide(TestClock.layer()),
          Effect.ensuring(
            Effect.sync(() => {
              mkdirHang.release();
              realpathHang.release();
              linkStat.release();
            }),
          ),
        );
      }),
    );
  });

  it.effect("shares a three-call budget and holds a timed-out mkdir's slot until it settles", () =>
    Effect.gen(function* () {
      const entries = yield* WorkspaceEntries.WorkspaceEntries;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentPath = yield* makeTempDir();
      const target = path.join(parentPath, "first");
      const hungPath = yield* appendSeparator(yield* makeTempDir());
      const healthyPath = yield* appendSeparator(yield* makeTempDir());
      const mkdir = makeHang(undefined);
      const realpath = makeHang(parentPath);
      const read = makeHang<Awaited<ReturnType<typeof NodeFSP.readdir>>>([]);
      const actualMkdir = NodeFSP.mkdir;
      let lateCreation = Promise.resolve(undefined);
      vi.spyOn(NodeFSP, "mkdir").mockImplementationOnce(() => {
        lateCreation = mkdir
          .hang()
          .then(() => actualMkdir(target))
          .then(() => undefined);
        return lateCreation;
      });
      const readdir = vi.mocked(NodeFSP.readdir);
      readdir.mockClear();
      readdir.mockImplementationOnce(read.hang as unknown as typeof NodeFSP.readdir);

      yield* Effect.gen(function* () {
        const creating = yield* Effect.forkChild(
          entries.createDirectory({ parentPath, name: "first" }).pipe(Effect.flip),
        );
        yield* Effect.promise(() => mkdir.called);
        vi.spyOn(NodeFSP, "realpath").mockImplementationOnce(realpath.hang);
        yield* Effect.forkChild(entries.createDirectory({ parentPath, name: "second" }));
        yield* Effect.promise(() => realpath.called);
        yield* Effect.forkChild(entries.browse({ partialPath: hungPath }));
        yield* Effect.promise(() => read.called);
        const queued = yield* Effect.forkChild(
          entries.browse({ partialPath: healthyPath }).pipe(Effect.flip),
          { startImmediately: true },
        );
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(queued)).toMatchObject({
          _tag: "WorkspaceEntriesReadDirectoryError",
          cause: { reason: { _tag: "TimedOut" } },
        });
        expect(yield* Fiber.join(creating)).toMatchObject({
          _tag: "WorkspaceEntriesCreateDirectoryFailedError",
          cause: { reason: { _tag: "TimedOut" } },
        });

        expect(yield* entries.browse({ partialPath: healthyPath }).pipe(Effect.flip)).toMatchObject(
          {
            _tag: "WorkspaceEntriesReadDirectoryError",
            cause: { reason: { _tag: "TimedOut" } },
          },
        );
        expect(readdir).toHaveBeenCalledTimes(1);
        expect(yield* fileSystem.exists(target)).toBe(false);

        mkdir.release();
        yield* Effect.promise(() => lateCreation);
        expect(yield* fileSystem.exists(target)).toBe(true);
        expect(yield* entries.browse({ partialPath: healthyPath })).toMatchObject({ entries: [] });
        expect(readdir).toHaveBeenCalledTimes(2);
      }).pipe(
        Effect.provide(TestClock.layer()),
        Effect.ensuring(
          Effect.promise(async () => {
            mkdir.release();
            realpath.release();
            read.release();
            await lateCreation.catch(() => {});
          }),
        ),
      );
    }),
  );

  describe("places", () => {
    it.effect("lists Home first, then only the home folders that exist", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const home = yield* makeTempDir({ prefix: "t3code-workspace-places-home-" });
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(path.join(home, "Desktop"));
        yield* fileSystem.makeDirectory(path.join(home, "Documents"));
        yield* fileSystem.makeDirectory(path.join(home, "Videos"));
        yield* writeTextFile(home, "Downloads");

        const result = yield* entries.places.pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Platform, "linux"),
        );

        expect(result.homePath).toBe(home);
        expect(result.places.filter((place) => place.group === "favorites")).toEqual([
          { id: "home", label: "Home", path: home, kind: "home", group: "favorites" },
          {
            id: "desktop",
            label: "Desktop",
            path: path.join(home, "Desktop"),
            kind: "desktop",
            group: "favorites",
          },
          {
            id: "documents",
            label: "Documents",
            path: path.join(home, "Documents"),
            kind: "documents",
            group: "favorites",
          },
          {
            id: "movies",
            label: "Videos",
            path: path.join(home, "Videos"),
            kind: "movies",
            group: "favorites",
          },
        ]);
        const locations = result.places.filter((place) => place.group === "locations");
        expect(locations[0]).toEqual({
          id: "volume:/",
          label: "/",
          path: "/",
          kind: "volume",
          group: "locations",
        });
        expect(locations.every((place) => place.kind === "volume")).toBe(true);
      }),
    );

    it.effect("names the macOS root after its /Volumes link and lists other volumes once", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) !== "darwin") return;
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const home = yield* makeTempDir({ prefix: "t3code-workspace-places-darwin-" });
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory(path.join(home, "Movies"));

        const result = yield* entries.places.pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );

        const rootLink = yield* Effect.promise(async () => {
          for (const name of await NodeFSP.readdir("/Volumes")) {
            const target = await NodeFSP.realpath(path.join("/Volumes", name)).catch(() => null);
            if (target === "/") return name;
          }
          return "/";
        });
        expect(result.places.map((place) => place.kind)).toEqual(
          expect.arrayContaining(["home", "movies", "applications"]),
        );
        const locations = result.places.filter((place) => place.group === "locations");
        expect(locations[0]).toMatchObject({ path: "/", label: rootLink });
        for (const volume of locations.slice(1)) {
          expect(volume.path.startsWith("/Volumes/")).toBe(true);
          expect(volume.path).not.toBe(path.join("/Volumes", rootLink));
          expect(["Recovery", "Preboot", "VM"]).not.toContain(volume.label);
        }
        expect(new Set(result.places.map((place) => place.id)).size).toBe(result.places.length);
      }),
    );

    it.effect("lists only real Linux mounts from mountinfo, skipping plain folders", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const home = yield* makeTempDir({ prefix: "t3code-workspace-places-mounts-" });
        const actualReadFile = NodeFSP.readFile;
        const mountInfo = [
          "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
          "30 22 0:5 / /proc rw,nosuid - proc proc rw",
          "31 22 0:6 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw",
          "40 22 8:17 / /mnt/data rw,relatime shared:5 - ext4 /dev/sdb1 rw",
          "41 22 0:40 / /mnt/wsl rw - tmpfs none rw",
          "42 22 8:48 / /mnt/wslg/distro rw - ext4 /dev/sdd rw",
          "43 22 0:41 / /mnt/c rw,noatime - 9p drvfs rw,dirsync",
          "44 22 8:33 / /media/user/My\\040Disk rw,nosuid shared:7 - vfat /dev/sdc1 rw",
          "45 22 0:45 / /run/media/user/scratch rw - tmpfs tmpfs rw",
          "46 22 7:0 / /media/snap rw - squashfs /dev/loop0 ro",
          "47 22 0:46 / /run/user/1000 rw - tmpfs tmpfs rw",
          "48 22 0:47 / /mnt/archive rw - autofs systemd-1 rw",
          "",
        ].join("\n");
        vi.spyOn(NodeFSP, "readFile").mockImplementation(((target, options) =>
          target === "/proc/self/mountinfo"
            ? Promise.resolve(mountInfo)
            : actualReadFile(target, options)) as typeof NodeFSP.readFile);

        const result = yield* entries.places.pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Platform, "linux"),
        );

        expect(
          result.places
            .filter((place) => place.group === "locations")
            .map((place) => [place.label, place.path]),
        ).toEqual([
          ["/", "/"],
          ["c", "/mnt/c"],
          ["data", "/mnt/data"],
          ["My Disk", "/media/user/My Disk"],
        ]);
      }),
    );

    it.effect("falls back to the usual mount folders when mountinfo cannot be read", () =>
      Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* makeTempDir({ prefix: "t3code-workspace-places-no-proc-" });
        for (const name of ["wsl", "wslg", "c"]) {
          yield* fileSystem.makeDirectory(path.join(home, name));
        }
        const mountEntries = yield* Effect.promise(() =>
          NodeFSP.readdir(home, { withFileTypes: true }),
        );
        const actualReadFile = NodeFSP.readFile;
        const readFile = vi
          .spyOn(NodeFSP, "readFile")
          .mockImplementation(((target, options) =>
            target === "/proc/self/mountinfo"
              ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
              : actualReadFile(target, options)) as typeof NodeFSP.readFile);
        const readdir = vi.mocked<
          (target: string, options: { withFileTypes: true }) => Promise<typeof mountEntries>
        >(NodeFSP.readdir);
        readdir.mockClear();
        readdir.mockImplementation((target) =>
          Promise.resolve(target === "/mnt" ? mountEntries : []),
        );

        const result = yield* entries.places.pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Username, "user"),
        );

        expect(readFile).toHaveBeenCalledWith("/proc/self/mountinfo", "utf8");
        expect(readdir.mock.calls.map(([target]) => target)).toEqual(
          expect.arrayContaining(["/mnt", "/media/user", "/run/media/user"]),
        );
        expect(result.places.map((place) => place.path)).toContain("/mnt/c");
        expect(result.places.map((place) => place.path)).not.toContain("/mnt/wsl");
        expect(result.places.map((place) => place.path)).not.toContain("/mnt/wslg");
      }),
    );
  });

  describe("searchDirectories", () => {
    const makeTree = Effect.fn(function* (directories: ReadonlyArray<string>) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeTempDir({ prefix: "t3code-workspace-search-dirs-" });
      for (const directory of directories) {
        yield* fileSystem.makeDirectory(path.join(root, ...directory.split("/")), {
          recursive: true,
        });
      }
      return { root, canonicalRoot: yield* Effect.promise(() => NodeFSP.realpath(root)) };
    });
    const searchDirectories = (
      input: Parameters<WorkspaceEntries.WorkspaceEntries["Service"]["searchDirectories"]>[0],
    ) =>
      Effect.flatMap(WorkspaceEntries.WorkspaceEntries, (entries) =>
        entries.searchDirectories(input),
      );
    const relativePaths = (result: {
      readonly entries: ReadonlyArray<{ readonly relativePath: string }>;
    }) => result.entries.map((entry) => entry.relativePath.replaceAll("\\", "/"));

    it.effect("ranks exact, prefix, boundary, substring, then fuzzy matches, shallow first", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, canonicalRoot } = yield* makeTree([
          "homework",
          "wxoxrxk",
          "my-work",
          "workshop",
          "a/work",
          "work",
          "unrelated",
        ]);

        const result = yield* searchDirectories({ rootPath: root, query: "Work" });

        expect(result.rootPath).toBe(canonicalRoot);
        expect(relativePaths(result)).toEqual([
          "work",
          "a/work",
          "workshop",
          "my-work",
          "homework",
          "wxoxrxk",
        ]);
        expect(result.entries[1]).toEqual({
          name: "work",
          fullPath: path.join(canonicalRoot, "a", "work"),
          relativePath: path.join("a", "work"),
        });
        expect(result.truncated).toBe(false);
      }),
    );

    it.effect("matches multi-segment queries against the relative path", () =>
      Effect.gen(function* () {
        const { root } = yield* makeTree(["other/docs/work", "docs/workbench", "docs/work"]);

        const result = yield* searchDirectories({ rootPath: root, query: "docs/work" });

        expect(relativePaths(result)).toEqual(["docs/work", "docs/workbench", "other/docs/work"]);
      }),
    );

    it.effect("stops at the depth limit and reports the cut", () =>
      Effect.gen(function* () {
        const { root } = yield* makeTree(["a/b/c/target"]);

        const shallow = yield* searchDirectories({ rootPath: root, query: "target", maxDepth: 3 });
        const deep = yield* searchDirectories({ rootPath: root, query: "target", maxDepth: 4 });

        expect(shallow).toMatchObject({ entries: [], truncated: true });
        expect(relativePaths(deep)).toEqual(["a/b/c/target"]);
      }),
    );

    it.effect("skips heavy and hidden folders unless the query names them", () =>
      Effect.gen(function* () {
        const { root } = yield* makeTree([
          "node_modules/pkg",
          "src/pkg",
          ".git/hooks",
          ".config/app",
          "Library/Caches",
        ]);

        const pkg = yield* searchDirectories({ rootPath: root, query: "pkg" });
        const intoModules = yield* searchDirectories({ rootPath: root, query: "node_modules/pkg" });
        const hooks = yield* searchDirectories({ rootPath: root, query: "hooks" });
        const app = yield* searchDirectories({ rootPath: root, query: "app" });
        const config = yield* searchDirectories({ rootPath: root, query: ".config" });
        const caches = yield* searchDirectories({ rootPath: root, query: "caches" });
        const library = yield* searchDirectories({ rootPath: root, query: "library" });
        const intoLibrary = yield* searchDirectories({ rootPath: root, query: "library/caches" });

        expect(relativePaths(pkg)).toEqual(["src/pkg"]);
        expect(relativePaths(intoModules)[0]).toBe("node_modules/pkg");
        expect(relativePaths(hooks)).toEqual([]);
        expect(relativePaths(app)).toEqual([]);
        expect(relativePaths(config)[0]).toBe(".config");
        expect(relativePaths(caches)).toEqual([]);
        expect(relativePaths(library)).toEqual(["Library"]);
        expect(relativePaths(intoLibrary)).toEqual(["Library/Caches"]);
      }),
    );

    it.effect("cuts results at the limit and marks them truncated", () =>
      Effect.gen(function* () {
        const { root } = yield* makeTree(["app-1", "app-2", "app-3", "app-10"]);

        const result = yield* searchDirectories({ rootPath: root, query: "app", limit: 2 });

        expect(relativePaths(result)).toEqual(["app-1", "app-2"]);
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("never follows symlinks while searching", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root } = yield* makeTree(["local"]);
        const outside = yield* makeTree(["target"]);
        yield* fileSystem.symlink(outside.root, path.join(root, "linked"));
        yield* fileSystem.symlink(root, path.join(root, "local", "loop"));

        const target = yield* searchDirectories({ rootPath: root, query: "target" });
        const linked = yield* searchDirectories({ rootPath: root, query: "linked" });

        expect(target.entries).toEqual([]);
        expect(linked.entries).toEqual([]);
      }),
    );

    it.effect("searches from the home folder for ~", () =>
      Effect.gen(function* () {
        const { root, canonicalRoot } = yield* makeTree(["Projects/t3"]);

        const result = yield* searchDirectories({ rootPath: "~", query: "t3" }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, root),
        );

        expect(result.rootPath).toBe(canonicalRoot);
        expect(relativePaths(result)).toEqual(["Projects/t3"]);
      }),
    );

    it.effect("rejects relative roots, foreign path styles, shares, and missing folders", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root } = yield* makeTree([]);
        yield* writeTextFile(root, "file.txt");
        const reject = (rootPath: string) =>
          searchDirectories({ rootPath, query: "x" }).pipe(Effect.flip);

        for (const rootPath of ["./src", "src", "../src"]) {
          expect(yield* reject(rootPath)).toMatchObject({
            _tag: "WorkspaceEntriesCurrentProjectRequiredError",
          });
        }
        expect(
          yield* reject("C:\\Code").pipe(Effect.provideService(HostProcess.Platform, "darwin")),
        ).toMatchObject({
          _tag: "WorkspaceEntriesWindowsPathUnsupportedError",
          platform: "darwin",
        });
        expect(
          yield* reject("\\\\server\\share").pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
          ),
        ).toMatchObject({ _tag: "WorkspaceEntriesReadDirectoryError", pathMissing: false });
        expect(yield* reject(path.join(root, "absent"))).toMatchObject({
          _tag: "WorkspaceEntriesReadDirectoryError",
          pathMissing: true,
        });
        expect(yield* reject(path.join(root, "file.txt"))).toMatchObject({
          _tag: "WorkspaceEntriesReadDirectoryError",
          pathMissing: false,
        });
      }),
    );

    const permissionDenied = () =>
      Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES", syscall: "opendir" }));

    it.effect("fails when the root itself cannot be read instead of finding nothing", () =>
      Effect.gen(function* () {
        const { root, canonicalRoot } = yield* makeTree(["app"]);
        const actualOpendir = NodeFSP.opendir;
        vi.spyOn(NodeFSP, "opendir").mockImplementation(((target, options) =>
          target === canonicalRoot
            ? permissionDenied()
            : actualOpendir(target, options)) as typeof NodeFSP.opendir);

        const error = yield* searchDirectories({ rootPath: root, query: "app" }).pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "WorkspaceEntriesReadDirectoryError",
          pathMissing: false,
          cause: { reason: { _tag: "PermissionDenied" } },
        });
      }),
    );

    it.effect("marks the search truncated when a subfolder cannot be read", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, canonicalRoot } = yield* makeTree(["locked/inner", "open"]);
        const actualOpendir = NodeFSP.opendir;
        vi.spyOn(NodeFSP, "opendir").mockImplementation(((target, options) =>
          target === path.join(canonicalRoot, "locked")
            ? permissionDenied()
            : actualOpendir(target, options)) as typeof NodeFSP.opendir);

        const result = yield* searchDirectories({ rootPath: root, query: "inner" });

        expect(result).toEqual({ rootPath: canonicalRoot, entries: [], truncated: true });
      }),
    );

    it.effect(
      "reads a huge folder in batches, keeps only the best matches, and stops in time",
      () =>
        Effect.gen(function* () {
          const { root, canonicalRoot } = yield* makeTree([]);
          const actualOpendir = NodeFSP.opendir;
          let reads = 0;
          const { close, closed } = makeClose();
          const endless = {
            read: () => {
              const index = reads++;
              return Promise.resolve({ name: `dir-${index}`, isDirectory: () => true });
            },
            close,
          };
          const opendir = vi
            .spyOn(NodeFSP, "opendir")
            .mockImplementation(((target, options) =>
              target === canonicalRoot
                ? Promise.resolve(endless)
                : actualOpendir(target, options)) as typeof NodeFSP.opendir);
          const startedAt = yield* Clock.currentTimeMillis;

          const result = yield* searchDirectories({ rootPath: root, query: "dir", limit: 3 });

          expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(3000);
          expect(opendir).toHaveBeenCalledWith(canonicalRoot, { bufferSize: 64 });
          expect(reads).toBeGreaterThan(64);
          expect(relativePaths(result)).toEqual(["dir-0", "dir-1", "dir-2"]);
          expect(result.truncated).toBe(true);
          yield* closed;
          expect(close).toHaveBeenCalledTimes(1);
        }),
    );

    it.effect("closes the folder handle when the search is interrupted", () =>
      Effect.gen(function* () {
        const { root, canonicalRoot } = yield* makeTree([]);
        const actualOpendir = NodeFSP.opendir;
        const pendingRead = makeHang(null);
        const { close, closed } = makeClose();
        vi.spyOn(NodeFSP, "opendir").mockImplementation(((target, options) =>
          target === canonicalRoot
            ? Promise.resolve({ read: pendingRead.hang, close })
            : actualOpendir(target, options)) as typeof NodeFSP.opendir);

        const search = yield* Effect.forkChild(searchDirectories({ rootPath: root, query: "x" }));
        yield* Effect.promise(() => pendingRead.called);
        yield* Fiber.interrupt(search);
        expect(close).not.toHaveBeenCalled();

        pendingRead.release();
        yield* closed;
        expect(close).toHaveBeenCalledTimes(1);
      }),
    );

    it.effect("closes a folder handle that opens after search interruption", () =>
      Effect.gen(function* () {
        const { root, canonicalRoot } = yield* makeTree([]);
        const actualOpendir = NodeFSP.opendir;
        const { close } = makeClose();
        const read = vi.fn(() => Promise.resolve(null));
        const opening = makeHang({ read, close });
        vi.spyOn(NodeFSP, "opendir").mockImplementation(((target, options) =>
          target === canonicalRoot
            ? opening.hang()
            : actualOpendir(target, options)) as typeof NodeFSP.opendir);

        const search = yield* Effect.forkChild(searchDirectories({ rootPath: root, query: "x" }));
        yield* Effect.promise(() => opening.called);
        yield* Fiber.interrupt(search);
        expect(close).not.toHaveBeenCalled();

        opening.release();
        yield* Effect.promise(() => opening.promise);
        expect(close).toHaveBeenCalledTimes(1);
        expect(read).not.toHaveBeenCalled();
      }),
    );

    it.effect("counts root checks against the search deadline", () =>
      Effect.gen(function* () {
        const { root, canonicalRoot } = yield* makeTree(["app"]);
        const realpath = makeHang(canonicalRoot);
        vi.spyOn(NodeFSP, "realpath").mockImplementationOnce(
          realpath.hang as unknown as typeof NodeFSP.realpath,
        );

        yield* Effect.gen(function* () {
          const search = yield* Effect.forkChild(
            searchDirectories({ rootPath: root, query: "app" }).pipe(Effect.flip),
          );
          yield* Effect.promise(() => realpath.called);
          yield* TestClock.adjust("1200 millis");

          expect(yield* Fiber.join(search)).toMatchObject({
            _tag: "WorkspaceEntriesReadDirectoryError",
            cause: { reason: { _tag: "TimedOut" } },
          });
        }).pipe(Effect.provide(TestClock.layer()), Effect.ensuring(Effect.sync(realpath.release)));
      }),
    );
  });
});

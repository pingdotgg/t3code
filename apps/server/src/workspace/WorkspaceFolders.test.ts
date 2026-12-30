// oxlint-disable effecttsgo/node-builtin-import -- FileSystem cannot create a FIFO.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_TRACKED_FOLDERS_MAX, type ProjectTrackedFolder } from "@t3tools/contracts/project";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import * as WorkspaceFolders from "./WorkspaceFolders.ts";

const isWithin = (path: Path.Path, root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

const projectId = ProjectId.make("project:workspace-folders");

const layerFor = (project?: {
  readonly workspaceRoot: string;
  readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
}) => {
  const sqlite = SqlitePersistence.layerMemory;
  const projectStore = Layer.effectDiscard(
    Effect.gen(function* () {
      if (project === undefined) return;
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        aggregateKind: "project",
        aggregateId: projectId,
        sequence: 1,
        eventId: EventId.make("event-workspace-folders-project"),
        type: "project.created",
        occurredAt: "2026-06-21T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: project.trackedFolders,
          createdAt: "2026-06-21T00:00:00.000Z",
          updatedAt: "2026-06-21T00:00:00.000Z",
        },
      });
    }),
  ).pipe(Layer.provideMerge(ProjectStore.layer), Layer.provide(sqlite));
  return WorkspaceFolders.layer.pipe(
    Layer.provide(projectStore),
    Layer.provideMerge(TaskFolderStore.layer.pipe(Layer.provide(sqlite))),
    Layer.provideMerge(
      GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-workspace-folders-" })),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
};

/** A real repository at `folder` with one initial commit. */
const gitRepository = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const run = (...args: ReadonlyArray<string>) =>
    git.execute({ operation: "workspace-folders-test", cwd: folder, args });
  yield* fileSystem.makeDirectory(folder, { recursive: true });
  yield* run("init", "-b", "main");
  yield* run(
    "-c",
    "user.name=Workspace folders",
    "-c",
    "user.email=workspace-folders@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
});

// Resolved, so a symlinked temp directory does not show up as a second spelling of each path.
const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-workspace-folders-" }),
  );
});

/** Writes only the entries Git metadata detection reads. Paths are relative to `root`. */
const writeGitLayout = Effect.fnUntraced(function* (
  root: string,
  layout: {
    readonly gitDirs: ReadonlyArray<string>;
    readonly directories?: ReadonlyArray<string>;
    readonly symlinks?: Readonly<Record<string, string>>;
    /** The `gitdir:` target by checkout, written as given. */
    readonly gitfiles: Readonly<Record<string, string>>;
  },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const gitDir of layout.gitDirs) {
    yield* fileSystem.makeDirectory(path.join(root, gitDir, "objects"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(root, gitDir, "HEAD"), "ref: refs/heads/main\n");
  }
  for (const directory of layout.directories ?? []) {
    yield* fileSystem.makeDirectory(path.join(root, directory), { recursive: true });
  }
  for (const [checkout, target] of Object.entries(layout.gitfiles)) {
    yield* fileSystem.makeDirectory(path.join(root, checkout), { recursive: true });
    yield* fileSystem.writeFileString(path.join(root, checkout, ".git"), `gitdir: ${target}\n`);
  }
  for (const [link, target] of Object.entries(layout.symlinks ?? {})) {
    yield* fileSystem.symlink(path.join(root, target), path.join(root, link));
  }
});

it("keeps a tracked Windows repository once even when discovery uses different casing", () => {
  const found = { path: "C:\\work\\Api", name: "Api", discovered: true };
  const tracked = { path: "c:\\work\\api", name: "Backend" };
  assert.deepEqual(WorkspaceFolders.mergeProjectFolders([found], [tracked]), [found]);

  const others = Array.from({ length: PROJECT_TRACKED_FOLDERS_MAX }, (_, i) => ({
    path: `C:\\work\\repo${i}`,
    name: `repo${i}`,
    discovered: true,
  }));
  assert.deepEqual(
    WorkspaceFolders.mergeProjectFolders(
      [...others, found],
      [tracked, { ...found, discovered: false }],
    ),
    [...others.slice(0, -1), tracked],
  );
});

it.layer(NodeServices.layer)("WorkspaceFolders", (it) => {
  it.effect("keeps sibling repositories when an entry vanishes during a directory listing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeTempDir;
      const wrapper = path.join(root, "src");
      const repo = path.join(wrapper, "api");
      yield* fs.makeDirectory(path.join(repo, ".git"), { recursive: true });
      for (const folder of [root, wrapper]) {
        const found = yield* WorkspaceFolders.discoverFolders(root).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectoryEntries: (directory) =>
              directory === folder
                ? fs.lstat(path.join(directory, "vanished")).pipe(Effect.as([]))
                : fs.readDirectoryEntries(directory),
          }),
        );
        assert.deepEqual(
          found.map((entry) => entry.path),
          [repo],
        );
      }
    }),
  );

  // A headless macOS service waits about 5 s in open() for each TCC-protected folder in `~`, then
  // gets EPERM. Each wait holds one of libuv's 4 threads, which every other fs call queues behind.
  it.effect("does not hold every libuv thread on folders whose listing stalls", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* makeTempDir;
      const protectedFolders = ["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures"];
      for (const name of protectedFolders) {
        yield* fs.makeDirectory(path.join(home, name));
      }
      yield* fs.makeDirectory(path.join(home, "code", "api", ".git"), { recursive: true });
      const isProtected = (target: string) =>
        protectedFolders.some((name) => isWithin(path, path.join(home, name), target));
      const denied = (method: string, target: string) =>
        PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method,
          pathOrDescriptor: target,
        });
      const firstStall = yield* Deferred.make<void>();
      let inFlight = 0;
      let peak = 0;
      const discovery = yield* WorkspaceFolders.discoverFolders(home).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (target) =>
            isProtected(target) ? Effect.fail(denied("stat", target)) : fs.stat(target),
          readDirectoryEntries: (directory) =>
            isProtected(directory)
              ? Effect.gen(function* () {
                  inFlight += 1;
                  peak = Math.max(peak, inFlight);
                  yield* Deferred.succeed(firstStall, undefined);
                  yield* Effect.sleep("5 seconds");
                  inFlight -= 1;
                  return yield* denied("readDirectoryEntries", directory);
                })
              : fs.readDirectoryEntries(directory),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(firstStall);
      yield* TestClock.adjust("1 minute");
      const found = yield* Fiber.join(discovery);
      assert.deepEqual(
        found.map((entry) => entry.path),
        [path.join(home, "code", "api")],
      );
      assert.isBelow(peak, 4);
    }),
  );

  it.effect("skips regular files and links outside the project at both discovery depths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const root = path.join(tmp, "project");
      const repo = path.join(root, "src", "api");
      yield* fs.makeDirectory(path.join(repo, ".git"), { recursive: true });
      const files = [path.join(root, "README"), path.join(root, "src", "main.ts")];
      for (const file of files) yield* fs.writeFileString(file, "");
      const drive = path.join(tmp, "drive");
      yield* fs.makeDirectory(path.join(drive, "checkout", ".git"), { recursive: true });
      const links = [path.join(root, "external"), path.join(root, "src", "checkout")] as const;
      yield* fs.symlink(drive, links[0]);
      yield* fs.symlink("../../drive/checkout", links[1]);
      const internal = path.join(root, "src", "internal");
      yield* fs.makeDirectory(path.join(root, "deep", "nested", "repo", ".git"), {
        recursive: true,
      });
      yield* fs.symlink("../deep/nested/repo", internal);
      const probes = new Set<string>();
      const found = yield* WorkspaceFolders.discoverFolders(root).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectoryEntries: (directory) => {
            probes.add(directory);
            return fs.readDirectoryEntries(directory);
          },
          stat: (target) => {
            probes.add(target);
            return fs.stat(target);
          },
        }),
      );
      assert.deepEqual(
        found.map((folder) => folder.path),
        [repo, internal],
      );
      for (const target of [...files, ...links]) {
        assert.isFalse(probes.has(target), target);
        assert.isFalse(probes.has(path.join(target, ".git")), target);
      }
    }),
  );

  it.effect("scans child repositories and the folders a code-workspace file lists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const root = path.join(tmp, "wrapper");
      const outside = path.join(tmp, "outside");
      // Labels are cut at 128 UTF-16 units; an emoji or flag across the cut is left out whole.
      const cut = `${"a".repeat(127)}🚀`;
      const fits = `${"b".repeat(126)}🚀`;
      const flag = `${"c".repeat(126)}🇩🇪`;
      const padded = `${" ".repeat(127)}🚀`;
      for (const folder of [
        ".git",
        `${cut}/.git`,
        `${fits}/.git`,
        `${flag}/.git`,
        `${padded}/.git`,
        "api/.git",
        "web/.git",
        "unrelated/.git",
        "sub/.git",
        "libs/hash/.git",
        "libs/semi/.git",
        "libs/a#b/.git",
        "libs/cont/.git",
        "libs/inline/.git",
        "extra/repo/.git",
        "extra/joined/.git",
        " notes",
        "notes",
        "src/svc/.git",
        "tree",
        ".hidden/.git",
        ".cache/inner/.git",
        "node_modules/.git",
        "../outside/.git",
      ]) {
        yield* fileSystem.makeDirectory(path.join(root, folder), { recursive: true });
      }
      if (!(yield* HostProcess.isWindows)) {
        yield* fileSystem.makeDirectory(path.join(root, "trailing "), { recursive: true });
      }
      yield* fileSystem.symlink(outside, path.join(root, "linked"));
      yield* fileSystem.symlink(root, path.join(root, "self"));
      // A worktree of `api`: its history is that repository's.
      yield* fileSystem.writeFileString(
        path.join(root, "tree", ".git"),
        `gitdir: ${path.join(root, "api", ".git", "worktrees", "tree")}\n`,
      );
      // Read as Git reads it: comments, quotes, escapes and keys outside `submodule` sections.
      yield* fileSystem.writeFileString(
        path.join(root, ".gitmodules"),
        [
          "[include]",
          "\tpath = extra/repo",
          '[submodule "sub"]',
          "\tpath = unrelated",
          "\tpath = sub",
          "\turl = https://example.test/sub.git",
          '[submodule "hash"]',
          "\tpath = libs/hash # pinned",
          '[submodule "semi"]',
          "\tpath = libs/semi ; pinned",
          '[submodule "quoted"]',
          '\tpath = "libs/a#b"',
          '[submodule "cont"]',
          "\tpath = libs/\\",
          "cont",
          '[submodule "inline"] path = libs/inline',
          '[submodule "joined"]',
          "\turl = https://example.test/joined.git\\",
          "\tpath = extra/joined",
          "",
        ].join("\n"),
      );
      // Workspace files sorted first that list no folders do not hide the valid one.
      yield* fileSystem.writeFileString(
        path.join(root, "old.code-workspace"),
        "{ this file is incomplete",
      );
      yield* fileSystem.writeFileString(
        path.join(root, "settings.code-workspace"),
        '{ "settings": {} }',
      );
      // A FIFO with no writer is skipped instead of blocking the scan.
      if (!(yield* HostProcess.isWindows)) {
        NodeChildProcess.execFileSync("mkfifo", [path.join(root, "pipe.code-workspace")]);
      }
      yield* fileSystem.writeFileString(
        path.join(root, "team.code-workspace"),
        `{
          // Editors write comments and trailing commas here.
          "folders": [
            // Entries that lead nowhere take none of the room the real ones need.
            ${Array.from({ length: 130 }, (_, index) => `{ "path": "gone-${index}" },`).join("")}
            { "path": "api", "name": "API" },
            { "path": " notes", "name": "Intended" },
            { "path": "notes ", "name": "TrailingSpace" },
            { "path": "notes" },
            { "path": "trailing /", "name": "TrailingSlash" },
            { "path": "../outside" },
            { "path": "gone" },
            { "path": "." },
          ],
        }`,
      );

      const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
      assert.deepEqual(yield* workspaceFolders.scan({ workspaceRoot: `${root}${path.sep}` }), {
        workspaceRoot: root,
        isGitRepository: true,
        codeWorkspaceFile: path.join(root, "team.code-workspace"),
        folders: [
          {
            path: path.join(root, "api"),
            name: "API",
            isGitRepository: true,
            source: "code-workspace",
          },
          {
            path: path.join(root, " notes"),
            name: "Intended",
            isGitRepository: false,
            source: "code-workspace",
          },
          {
            path: path.join(root, "notes"),
            name: "notes",
            isGitRepository: false,
            source: "code-workspace",
          },
          { path: outside, name: "outside", isGitRepository: true, source: "code-workspace" },
          { path: path.join(root, padded), name: "🚀", isGitRepository: true, source: "child" },
          // A dot-folder that owns its `.git` is a repository; one without is not looked inside.
          {
            path: path.join(root, ".hidden"),
            name: ".hidden",
            isGitRepository: true,
            source: "child",
          },
          {
            path: path.join(root, cut),
            name: "a".repeat(127),
            isGitRepository: true,
            source: "child",
          },
          { path: path.join(root, fits), name: fits, isGitRepository: true, source: "child" },
          {
            path: path.join(root, flag),
            name: "c".repeat(126),
            isGitRepository: true,
            source: "child",
          },
          // One level below a plain folder is looked into.
          {
            path: path.join(root, "extra", "joined"),
            name: "joined",
            isGitRepository: true,
            source: "child",
          },
          {
            path: path.join(root, "extra", "repo"),
            name: "repo",
            isGitRepository: true,
            source: "child",
          },
          {
            path: path.join(root, "src", "svc"),
            name: "svc",
            isGitRepository: true,
            source: "child",
          },
          {
            path: path.join(root, "unrelated"),
            name: "unrelated",
            isGitRepository: true,
            source: "child",
          },
          { path: path.join(root, "web"), name: "web", isGitRepository: true, source: "child" },
        ],
      });
      assert.equal(
        (yield* workspaceFolders.scan({ workspaceRoot: path.join(root, "gone") }).pipe(Effect.flip))
          ._tag,
        "WorkspaceFoldersError",
      );
    }).pipe(Effect.provide(layerFor())),
  );

  it.effect("finds the repositories inside a project folder from disk each time", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const workspaceRoot = path.join(tmp, "wrapper");
      const outside = path.join(tmp, "outside");
      const repository = (name: string) => path.join(workspaceRoot, "src", name);
      for (const folder of ["src/api/.git", "src/notes", "docs/.git", "vendor/big/.git", "tree"]) {
        yield* fileSystem.makeDirectory(path.join(workspaceRoot, folder), { recursive: true });
      }
      // A separate Git directory owns its history even though the checkout's .git is a file.
      const checkout = path.join(workspaceRoot, "separate");
      const gitDir = path.join(tmp, "metadata");
      yield* fileSystem.makeDirectory(checkout);
      for (const entry of ["objects", "refs"]) {
        yield* fileSystem.makeDirectory(path.join(gitDir, entry), { recursive: true });
      }
      yield* fileSystem.writeFileString(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      yield* fileSystem.writeFileString(path.join(gitDir, "config"), "[core]\n\tbare = false\n");
      yield* fileSystem.writeFileString(
        path.join(checkout, ".git"),
        `gitdir: ${path.relative(checkout, gitDir)}\n`,
      );
      // A submodule's owning Git project may sit above the selected T3 project.
      const submodule = path.join(workspaceRoot, "submodule");
      yield* fileSystem.makeDirectory(submodule);
      yield* fileSystem.makeDirectory(path.join(tmp, ".git"));
      yield* fileSystem.writeFileString(
        path.join(tmp, ".gitmodules"),
        '[submodule "submodule"]\n\tpath = wrapper/submodule\n',
      );
      yield* fileSystem.writeFileString(
        path.join(submodule, ".git"),
        `gitdir: ${path.relative(submodule, gitDir)}\n`,
      );
      // A worktree of `docs` follows that repository, even when a workspace file lists it.
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "tree", ".git"),
        `gitdir: ${path.join(workspaceRoot, "docs", ".git", "worktrees", "tree")}\n`,
      );
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "team.code-workspace"),
        JSON.stringify({ folders: [{ path: "tree" }] }),
      );
      yield* fileSystem.makeDirectory(path.join(outside, ".git"), { recursive: true });
      // A link to a repository elsewhere is not inside the project.
      yield* fileSystem.symlink(outside, path.join(workspaceRoot, "linked"));
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "t3.json"),
        JSON.stringify({ ignoreRepositories: ["vendor/big"] }),
      );
      // The stored list is only trusted for what someone added.
      const trackedFolders = [
        { path: path.join(workspaceRoot, "gone"), name: "gone", discovered: true },
        { path: outside, name: "Outside" },
      ];

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        const listed = Effect.map(workspaceFolders.list({ projectId }), ({ folders }) =>
          folders.map((folder) => [folder.name, folder.path]),
        );
        assert.deepEqual(yield* listed, [
          ["docs", path.join(workspaceRoot, "docs")],
          ["separate", checkout],
          ["api", repository("api")],
          ["Outside", outside],
        ]);
        yield* fileSystem.makeDirectory(path.join(repository("web"), ".git"), { recursive: true });
        yield* fileSystem.remove(repository("api"), { recursive: true });
        assert.deepEqual(yield* listed, [
          ["docs", path.join(workspaceRoot, "docs")],
          ["separate", checkout],
          ["web", repository("web")],
          ["Outside", outside],
        ]);
      }).pipe(Effect.provide(layerFor({ workspaceRoot, trackedFolders })));
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "skips a FIFO t3.json or .gitmodules instead of blocking discovery",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaceRoot = yield* makeTempDir;
        yield* fileSystem.makeDirectory(path.join(workspaceRoot, "api", ".git"), {
          recursive: true,
        });
        for (const name of ["t3.json", ".gitmodules"]) {
          NodeChildProcess.execFileSync("mkfifo", [path.join(workspaceRoot, name)]);
        }

        const found = yield* WorkspaceFolders.discoverFolders(workspaceRoot);

        assert.deepEqual(
          found.map((folder) => folder.path),
          [path.join(workspaceRoot, "api")],
        );
      }),
  );

  it.effect("leaves out the git dependencies Mix clones into deps/ without a t3.json", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* makeTempDir;
      yield* fileSystem.writeFileString(path.join(workspaceRoot, "mix.exs"), "");
      yield* fileSystem.writeFileString(path.join(workspaceRoot, ".gitignore"), "/deps/\n");
      // `mix deps.get` clones `{:heroicons, github: ...}` here, with its own history.
      for (const folder of [".git", "deps/heroicons/.git", "code/.git"]) {
        yield* fileSystem.makeDirectory(path.join(workspaceRoot, folder), { recursive: true });
      }

      const found = yield* WorkspaceFolders.discoverFolders(workspaceRoot);

      assert.deepEqual(
        found.map((folder) => folder.path),
        [path.join(workspaceRoot, "code")],
      );
    }),
  );

  it.effect("skips ignored packages and reads each .gitmodules once per discovery", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const root = path.join(tmp, "project");
      const gitDir = path.join(tmp, "metadata");
      for (const folder of [
        ".git",
        "apps/web/.git",
        "packages/big/.git",
        "packages/small/.git",
        "vendor/a/.git",
        "vendor/b",
        "vendor/c",
      ]) {
        yield* fs.makeDirectory(path.join(root, folder), { recursive: true });
      }
      for (const entry of ["objects", "refs"]) {
        yield* fs.makeDirectory(path.join(gitDir, entry), { recursive: true });
      }
      yield* fs.writeFileString(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      const submodules = ["libs/one", "libs/two", "libs/three"];
      for (const submodule of submodules) {
        const checkout = path.join(root, submodule);
        yield* fs.makeDirectory(checkout, { recursive: true });
        yield* fs.writeFileString(path.join(checkout, ".git"), `gitdir: ${gitDir}\n`);
      }
      const gitmodules = path.join(root, ".gitmodules");
      yield* fs.writeFileString(
        gitmodules,
        submodules
          .map((submodule) => `[submodule "${submodule}"]\n\tpath = ${submodule}\n`)
          .join(""),
      );
      // A link to a file, as agent repos keep for instructions, says nothing about ignored folders.
      yield* fs.writeFileString(path.join(root, "AGENTS.md"), "");
      yield* fs.symlink(path.join(root, "AGENTS.md"), path.join(root, "CLAUDE.md"));
      yield* fs.writeFileString(
        path.join(root, "t3.json"),
        JSON.stringify({ ignoreRepositories: ["vendor", "packages/big"] }),
      );
      const vendor = path.join(root, "vendor");
      const big = path.join(root, "packages", "big");
      let ignoredProbes = 0;
      let gitmodulesReads = 0;
      const found = yield* WorkspaceFolders.discoverFolders(root).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (target) => {
            if (
              (isWithin(path, vendor, target) && target !== path.join(vendor, ".git")) ||
              isWithin(path, big, target)
            ) {
              ignoredProbes += 1;
            }
            return fs.stat(target);
          },
          readFileString: (target, encoding) => {
            if (target === gitmodules) gitmodulesReads += 1;
            return fs.readFileString(target, encoding);
          },
        }),
      );
      assert.deepEqual(
        found.map((folder) => folder.path),
        [path.join(root, "apps", "web"), path.join(root, "packages", "small")],
      );
      assert.deepEqual(
        { ignoredProbes, gitmodulesReads },
        { ignoredProbes: 0, gitmodulesReads: 1 },
        "discovery probed ignored packages or reread .gitmodules",
      );
    }),
  );

  it.effect("reports each tracked folder's state and grants a thread the ones outside", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const workspaceRoot = path.join(tmp, "app");
      const folder = (name: string, ...segments: ReadonlyArray<string>) => ({
        name,
        path: path.join(tmp, ...segments),
      });
      const inside = folder("web", "app", "packages", "web");
      const repository = folder("api", "api");
      const missing = folder("gone", "gone");
      const linked = folder("shared", "app", "linked");
      const shared = path.join(tmp, "shared");
      const worktree = path.join(tmp, "tree");
      // `lib` is checked out with a submodule of its own; `docs` was never initialized. A path
      // listed twice is one submodule. Git reads config keys in any case, so `PATH` declares one.
      // `ext` is a symlink out of the repository, so what it leads to is no submodule of it.
      const gitmodules =
        '[submodule "lib"]\n\tpath = vendor/lib\n[submodule "docs"]\n\tpath = docs\n[submodule "again"]\n\tpath = vendor/lib\n[submodule "out"]\n\tpath = ext/x\n';
      for (const root of [workspaceRoot, worktree]) {
        yield* fileSystem.makeDirectory(path.join(root, "vendor", "lib", "deep", ".git"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(path.join(root, "docs"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(root, "vendor", "lib", ".git"), "gitdir: x\n");
        yield* fileSystem.writeFileString(path.join(root, ".gitmodules"), gitmodules);
        yield* fileSystem.writeFileString(
          path.join(root, "vendor", "lib", ".gitmodules"),
          '[submodule "deep"]\n\tPATH = deep\n',
        );
      }
      for (const directory of [inside.path, shared]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true });
      }
      yield* fileSystem.symlink(shared, linked.path);
      yield* fileSystem.makeDirectory(path.join(tmp, "elsewhere", "x", ".git"), {
        recursive: true,
      });
      yield* fileSystem.symlink(path.join(tmp, "elsewhere"), path.join(workspaceRoot, "ext"));

      yield* Effect.gen(function* () {
        yield* gitRepository(repository.path);
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        assert.deepEqual(yield* workspaceFolders.list({ projectId }), {
          folders: [
            { ...inside, state: "plain" },
            { ...repository, state: "git" },
            { ...missing, state: "missing" },
            { ...linked, state: "plain" },
          ],
        });
        assert.deepEqual(yield* workspaceFolders.forThread({ projectId, worktreePath: null }), {
          folders: [
            { ...inside, isGitRepository: false },
            { ...repository, isGitRepository: true },
            { ...linked, isGitRepository: false },
          ],
          // A symlink inside the project folder still leads outside it.
          extraRoots: [repository.path, linked.path, shared],
        });
        assert.deepEqual(yield* workspaceFolders.forThread({ projectId, worktreePath: worktree }), {
          folders: [],
          extraRoots: [],
        });
        const { folders } = yield* workspaceFolders.forThread({ projectId, worktreePath: null });
        assert.deepEqual(
          yield* workspaceFolders.submodules({ projectId, worktreePath: null, folders }),
          [
            { name: "lib", path: path.join(workspaceRoot, "vendor", "lib"), isGitRepository: true },
            {
              name: "deep",
              path: path.join(workspaceRoot, "vendor", "lib", "deep"),
              isGitRepository: true,
            },
          ],
        );
        // A worktree reaches its own submodules, named by where the project folder has them.
        assert.deepEqual(
          yield* workspaceFolders.submodules({ projectId, worktreePath: worktree, folders: [] }),
          [
            {
              name: "lib",
              path: path.join(worktree, "vendor", "lib"),
              isGitRepository: true,
              repositoryPath: path.join(workspaceRoot, "vendor", "lib"),
            },
            {
              name: "deep",
              path: path.join(worktree, "vendor", "lib", "deep"),
              isGitRepository: true,
              repositoryPath: path.join(workspaceRoot, "vendor", "lib", "deep"),
            },
          ],
        );
      }).pipe(
        Effect.provide(
          layerFor({ workspaceRoot, trackedFolders: [inside, repository, missing, linked] }),
        ),
      );
    }),
  );

  it.effect("gives a task folder thread its worktrees, never the checkouts they came from", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const ctx = path.join(tmp, "x", "ctx");
      const app = path.join(tmp, "x", "app");
      const lib = path.join(ctx, "vendor", "lib");
      // The worktrees directory is reached through a symlink, as on a machine that moved it.
      const realWorktrees = path.join(tmp, "disk", "worktrees");
      const worktrees = path.join(tmp, "worktrees");
      const taskRoot = path.join(worktrees, "x", "feature-0123");
      for (const directory of [
        lib,
        app,
        path.join(realWorktrees, "x", "feature-0123", "ctx", "vendor", "lib"),
        path.join(realWorktrees, "x", "feature-0123", "app"),
        path.join(realWorktrees, "x", "single"),
      ]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true });
      }
      yield* fileSystem.symlink(realWorktrees, worktrees);
      const trackedFolders = [
        { name: "app", path: app },
        { name: "lib", path: lib },
      ];

      yield* Effect.gen(function* () {
        const taskFolders = yield* TaskFolderStore.TaskFolderStore;
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        const taskFolder = {
          root: taskRoot,
          projectId,
          projectRoot: ctx,
          anchor: path.join(tmp, "x"),
          projectPath: path.join(taskRoot, "ctx"),
          projectIsWorktree: true,
          repositories: [
            { repositoryPath: app, worktreePath: path.join(taskRoot, "app"), name: "app" },
            {
              repositoryPath: lib,
              worktreePath: path.join(taskRoot, "ctx", "vendor", "lib"),
              name: "lib",
            },
          ],
        };
        // A lookup on the empty table first, so the write has to clear what it learned.
        assert.isNull(yield* taskFolders.findContaining(path.join(taskRoot, "app")));
        yield* taskFolders.put(taskFolder);
        const expected = {
          folders: [
            {
              name: "app",
              path: path.join(taskRoot, "app"),
              isGitRepository: true,
              repositoryPath: app,
            },
            {
              name: "lib",
              path: path.join(taskRoot, "ctx", "vendor", "lib"),
              isGitRepository: true,
              repositoryPath: lib,
            },
          ],
          // Only the sibling lies outside the thread's folder, under both of its spellings.
          extraRoots: [
            path.join(taskRoot, "app"),
            path.join(realWorktrees, "x", "feature-0123", "app"),
          ],
        };
        // The thread stores the path as named; a sandbox or Git may hand back the resolved one.
        for (const worktreePath of [
          path.join(taskRoot, "ctx"),
          path.join(realWorktrees, "x", "feature-0123", "ctx"),
        ]) {
          assert.deepEqual(
            yield* workspaceFolders.forThread({ projectId, worktreePath }),
            expected,
          );
        }
        assert.deepEqual(
          yield* taskFolders.findContaining(
            path.join(realWorktrees, "x", "feature-0123", "app", "src"),
          ),
          taskFolder,
        );
        // A single worktree beside it is no task folder.
        assert.deepEqual(
          yield* workspaceFolders.forThread({
            projectId,
            worktreePath: path.join(worktrees, "x", "single"),
          }),
          { folders: [], extraRoots: [] },
        );
      }).pipe(Effect.provide(layerFor({ workspaceRoot: ctx, trackedFolders })));
    }),
  );

  it.effect("grants a linked worktree its project's shared Git directory", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      yield* writeGitLayout(tmp, {
        gitDirs: ["main/.git"],
        directories: ["main/.git/worktrees/wt"],
        gitfiles: { wt: "../main/.git/worktrees/wt" },
      });

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        assert.deepEqual(
          yield* workspaceFolders.forThread({ projectId, worktreePath: path.join(tmp, "wt") }),
          { folders: [], extraRoots: [], vcsRoots: [path.join(tmp, "main", ".git")] },
        );
      }).pipe(
        Effect.provide(layerFor({ workspaceRoot: path.join(tmp, "main"), trackedFolders: [] })),
      );
    }),
  );

  it.effect("grants no Git directory to a thread in the project checkout", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      yield* writeGitLayout(tmp, { gitDirs: ["main/.git"], gitfiles: {} });

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        assert.deepEqual(yield* workspaceFolders.forThread({ projectId, worktreePath: null }), {
          folders: [],
          extraRoots: [],
        });
      }).pipe(
        Effect.provide(layerFor({ workspaceRoot: path.join(tmp, "main"), trackedFolders: [] })),
      );
    }),
  );

  it.effect(
    "grants the canonical Git directory when a worktree points through its own symlink",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const tmp = yield* makeTempDir;
        yield* writeGitLayout(tmp, {
          gitDirs: ["main/.git"],
          directories: ["main/.git/worktrees/wt"],
          gitfiles: { wt: "./git-link/worktrees/wt" },
          symlinks: { "wt/git-link": "main/.git" },
        });

        yield* Effect.gen(function* () {
          const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
          assert.deepEqual(
            yield* workspaceFolders.forThread({ projectId, worktreePath: path.join(tmp, "wt") }),
            { folders: [], extraRoots: [], vcsRoots: [path.join(tmp, "main", ".git")] },
          );
        }).pipe(
          Effect.provide(layerFor({ workspaceRoot: path.join(tmp, "main"), trackedFolders: [] })),
        );
      }),
  );

  it.effect("grants a separate Git directory stored under a folder named worktrees", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      yield* writeGitLayout(tmp, {
        gitDirs: ["worktrees/repo"],
        directories: ["worktrees/repo/worktrees/wt"],
        gitfiles: {
          project: path.join(tmp, "worktrees", "repo"),
          wt: path.join(tmp, "worktrees", "repo", "worktrees", "wt"),
        },
      });

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        assert.deepEqual(
          yield* workspaceFolders.forThread({ projectId, worktreePath: path.join(tmp, "wt") }),
          { folders: [], extraRoots: [], vcsRoots: [path.join(tmp, "worktrees", "repo")] },
        );
      }).pipe(
        Effect.provide(layerFor({ workspaceRoot: path.join(tmp, "project"), trackedFolders: [] })),
      );
    }),
  );

  it.effect("grants a nested project's Git directory, not the enclosing repository's", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      yield* writeGitLayout(tmp, {
        gitDirs: ["outer/.git", "outer/nested/.git"],
        directories: ["outer/nested/.git/worktrees/wt"],
        gitfiles: { wt: "../outer/nested/.git/worktrees/wt" },
      });

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        assert.deepEqual(
          yield* workspaceFolders.forThread({ projectId, worktreePath: path.join(tmp, "wt") }),
          { folders: [], extraRoots: [], vcsRoots: [path.join(tmp, "outer", "nested", ".git")] },
        );
      }).pipe(
        Effect.provide(
          layerFor({ workspaceRoot: path.join(tmp, "outer/nested"), trackedFolders: [] }),
        ),
      );
    }),
  );

  it.effect.each([
    {
      label: "points at another repository",
      project: "main",
      layout: {
        gitDirs: ["main/.git", "other/.git"],
        gitfiles: { wt: "../other/.git" },
      },
    },
    {
      label: "matches a symlink planted in the project's writable worktrees admin directory",
      project: "linked",
      layout: {
        gitDirs: ["main/.git", "other/.git"],
        directories: ["main/.git/worktrees"],
        symlinks: { "main/.git/worktrees/linked": "other/.git" },
        gitfiles: { linked: "../main/.git/worktrees/linked", wt: "../other/.git" },
      },
    },
    {
      label: "points at the repository enclosing a nested project whose .git lost its HEAD",
      project: "outer/nested",
      layout: {
        gitDirs: ["outer/.git"],
        directories: ["outer/nested/.git/objects"],
        gitfiles: { wt: "../outer/.git" },
      },
    },
    {
      label: "points at the repository enclosing a missing project",
      project: "outer/removed",
      layout: { gitDirs: ["outer/.git"], gitfiles: { wt: "../outer/.git" } },
    },
  ])("grants no Git directory when a worktree $label", ({ project, layout }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      yield* writeGitLayout(tmp, layout);

      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        assert.deepEqual(
          yield* workspaceFolders.forThread({ projectId, worktreePath: path.join(tmp, "wt") }),
          { folders: [], extraRoots: [] },
        );
      }).pipe(
        Effect.provide(layerFor({ workspaceRoot: path.join(tmp, project), trackedFolders: [] })),
      );
    }),
  );

  it.effect("grants no Git directory when a writable root cannot be resolved", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const project = path.join(tmp, "repos", "project");
      const projectWt = path.join(tmp, "task", "project");
      const removedWt = path.join(tmp, "task", "removed");
      yield* writeGitLayout(tmp, {
        gitDirs: ["repos/project/.git"],
        directories: ["repos/project/.git/worktrees/project"],
        gitfiles: { "task/project": path.join(project, ".git", "worktrees", "project") },
      });

      yield* Effect.gen(function* () {
        const taskFolders = yield* TaskFolderStore.TaskFolderStore;
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        yield* taskFolders.put({
          root: path.join(tmp, "task"),
          projectId,
          projectRoot: project,
          anchor: path.join(tmp, "repos"),
          projectPath: projectWt,
          projectIsWorktree: true,
          repositories: [
            {
              repositoryPath: path.join(tmp, "repos", "removed"),
              worktreePath: removedWt,
              name: "removed",
            },
          ],
        });
        const workspace = yield* workspaceFolders.forThread({ projectId, worktreePath: projectWt });
        assert.deepEqual(workspace.extraRoots, [removedWt]);
        assert.isUndefined(workspace.vcsRoots);
      }).pipe(Effect.provide(layerFor({ workspaceRoot: project, trackedFolders: [] })));
    }),
  );

  it.effect(
    "grants task-folder shared Git metadata for recorded worktrees and excludes unrecorded checkouts",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* makeTempDir;
        const taskCtx = path.join(tmp, "repos", "ctx");
        const taskApp = path.join(tmp, "repos", "app");
        const taskExcluded = path.join(tmp, "repos", "ctx", "excluded");
        const taskRoot = path.join(tmp, "task-wt");
        const taskCtxWt = path.join(taskRoot, "ctx");
        const taskAppWt = path.join(taskRoot, "app");
        const taskExcludedWt = path.join(taskCtxWt, "excluded");

        for (const [repo, wt, name] of [
          [taskCtx, taskCtxWt, "ctx"],
          [taskApp, taskAppWt, "app"],
          [taskExcluded, taskExcludedWt, "excluded"],
        ] as const) {
          yield* fileSystem.makeDirectory(path.join(repo, ".git", "objects"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(repo, ".git", "worktrees", name), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(wt, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(repo, ".git", "HEAD"),
            "ref: refs/heads/main\n",
          );
          yield* fileSystem.writeFileString(
            path.join(wt, ".git"),
            `gitdir: ${path.join(repo, ".git", "worktrees", name)}\n`,
          );
        }

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolderStore.TaskFolderStore;
          const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
          yield* taskFolders.put({
            root: taskRoot,
            projectId,
            projectRoot: taskCtx,
            anchor: path.join(tmp, "repos"),
            projectPath: taskCtxWt,
            projectIsWorktree: true,
            repositories: [{ repositoryPath: taskApp, worktreePath: taskAppWt, name: "app" }],
          });
          assert.deepEqual(
            yield* workspaceFolders.forThread({ projectId, worktreePath: taskCtxWt }),
            {
              folders: [
                {
                  name: "app",
                  path: taskAppWt,
                  isGitRepository: true,
                  repositoryPath: taskApp,
                },
                {
                  name: "excluded",
                  path: taskExcludedWt,
                  isGitRepository: true,
                  repositoryPath: taskExcluded,
                },
              ],
              extraRoots: [taskAppWt],
              vcsRoots: [path.join(taskCtx, ".git"), path.join(taskApp, ".git")],
            },
          );
        }).pipe(
          Effect.provide(
            layerFor({
              workspaceRoot: taskCtx,
              trackedFolders: [
                { name: "app", path: taskApp },
                { name: "excluded", path: taskExcluded },
              ],
            }),
          ),
        );
      }),
  );
});

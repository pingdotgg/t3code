import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  RuntimePathCheckError,
  RuntimeUnavailableError,
  type ProjectRuntimeConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { layer as processRunnerLayer } from "../processRunner.ts";
import { runRuntimePathCheck } from "./runtimePathCheck.ts";

const hostRuntime = (
  rest: Partial<ProjectRuntimeConfig> = {},
  exec: Partial<ProjectRuntimeConfig["exec"]> = {},
): ProjectRuntimeConfig => ({
  displayName: "Test runtime",
  status: { args: ["true"], runningPattern: "running" },
  start: { args: ["true"] },
  exec: { args: ["env"], cwd: "args", ...exec },
  ...rest,
});

const layer = processRunnerLayer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-path-check-" }),
  );
  const makeFolder = (name: string) =>
    Effect.gen(function* () {
      const folder = path.join(parent, name);
      yield* fs.makeDirectory(folder, { recursive: true });
      return folder;
    });
  const checkFiles = (folder: string) =>
    fs
      .readDirectory(folder)
      .pipe(Effect.map((names) => names.filter((name) => name.startsWith(".t3-runtime-check-"))));
  const makeLinkedWorktree = Effect.gen(function* () {
    const main = yield* makeFolder("main");
    const worktree = yield* makeFolder("feature");
    const worktreeGitDir = path.join(main, ".git", "worktrees", "feature");
    yield* fs.makeDirectory(worktreeGitDir, { recursive: true });
    yield* fs.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
    yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
    return { main, worktree };
  });
  return { fs, path, parent, makeFolder, checkFiles, makeLinkedWorktree };
});

const check = (
  runtime: ProjectRuntimeConfig,
  projectRoot: string,
  paths: ReadonlyArray<{
    readonly label: "worktrees" | "attachments";
    readonly hostPath: string;
  }> = [],
) =>
  runRuntimePathCheck({
    runtime,
    runtimeId: "test",
    projectRoot,
    paths,
  });

const describeFailure = (
  runtime: ProjectRuntimeConfig,
  result: Effect.Success<ReturnType<typeof check>>,
) =>
  new RuntimePathCheckError({
    runtimeId: "test",
    displayName: runtime.displayName,
    projectName: "app",
    hostLabel: "Host",
    problems: result.problems,
  }).message;

it.live("reports ok for paths the runtime sees at the same location", () =>
  Effect.gen(function* () {
    const { makeFolder, checkFiles } = yield* setup;
    const project = yield* makeFolder("app");
    const attachments = yield* makeFolder("attachments");
    const result = yield* check(hostRuntime(), project, [
      { label: "attachments", hostPath: attachments },
    ]);
    assert.deepEqual(result, { problems: [], checkedCount: 2 });
    assert.deepEqual(yield* checkFiles(project), []);
    assert.deepEqual(yield* checkFiles(attachments), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("flags a mapped folder that is empty or absent in the runtime", () =>
  Effect.gen(function* () {
    const { path, parent, makeFolder, checkFiles } = yield* setup;
    const project = yield* makeFolder("app");
    const attachments = yield* makeFolder("attachments");
    const worktrees = yield* makeFolder("worktrees");
    const emptyMount = yield* makeFolder("empty-mount");
    const absent = path.join(parent, "absent-in-runtime");
    const runtime = hostRuntime({
      pathMap: [
        { hostPath: attachments, runtimePath: emptyMount },
        { hostPath: worktrees, runtimePath: absent },
      ],
    });
    const result = yield* check(runtime, project, [
      { label: "attachments", hostPath: attachments },
      { label: "worktrees", hostPath: worktrees },
    ]);
    assert.isNotEmpty(result.problems);
    assert.deepEqual(
      result.problems.map(({ label, problem, runtimePath }) => ({ label, problem, runtimePath })),
      [
        { label: "attachments", problem: "not-shared", runtimePath: emptyMount },
        { label: "worktrees", problem: "missing", runtimePath: absent },
      ],
    );
    const message = describeFailure(runtime, result);
    assert.include(message, "Host:");
    assert.include(message, attachments);
    assert.include(message, emptyMount);
    assert.include(message, "Fix:");
    assert.deepEqual(yield* checkFiles(project), []);
    assert.deepEqual(yield* checkFiles(attachments), []);
    assert.deepEqual(yield* checkFiles(worktrees), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("reports a host folder that does not exist without running inside the runtime", () =>
  Effect.gen(function* () {
    const { path, parent } = yield* setup;
    const gone = path.join(parent, "gone");
    const result = yield* check(hostRuntime({}, { args: ["sh", "-c", "exit 99", "unused"] }), gone);
    assert.isNotEmpty(result.problems);
    assert.deepEqual(
      result.problems.map(({ label, problem }) => ({ label, problem })),
      [{ label: "project", problem: "host-missing" }],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("creates a missing worktrees folder", () =>
  Effect.gen(function* () {
    const { fs, path, parent, makeFolder } = yield* setup;
    const project = yield* makeFolder("app");
    const worktrees = path.join(parent, "worktrees", "app");
    const result = yield* check(hostRuntime(), project, [
      { label: "worktrees", hostPath: worktrees },
    ]);
    assert.isEmpty(result.problems);
    assert.isTrue(yield* fs.exists(worktrees));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("leaves no check file behind when the runtime itself fails", () =>
  Effect.gen(function* () {
    const { makeFolder, checkFiles } = yield* setup;
    const project = yield* makeFolder("app");
    const runtime = hostRuntime(
      {},
      { args: ["sh", "-c", "cat > /dev/null; exit 125", "unused"], failureExitCode: 125 },
    );
    const error = yield* Effect.flip(check(runtime, project));
    assert.instanceOf(error, RuntimeUnavailableError);
    assert.deepEqual(yield* checkFiles(project), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("warns without blocking when the default workdir differs", () =>
  Effect.gen(function* () {
    const { makeFolder } = yield* setup;
    const project = yield* makeFolder("app");
    const result = yield* check(hostRuntime({}, { cwd: "inner" }), project);
    assert.isEmpty(result.problems);
    assert.equal(result.warning?.expected, project);
    assert.notEqual(result.warning?.actual, project);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("writes a git work tree's check file inside .git, where git status never sees it", () =>
  Effect.gen(function* () {
    const { fs, path, parent, makeFolder, checkFiles } = yield* setup;
    const project = yield* makeFolder("app");
    const gitTemp = path.join(project, ".git", "t3code-tmp");
    yield* fs.makeDirectory(path.join(project, ".git"));
    const seenAtRoot = path.join(parent, "seen-at-root");
    const seenInGit = path.join(parent, "seen-in-git");
    // Lists both folders while the check files exist, then runs the check itself.
    const runtime = hostRuntime(
      {},
      {
        args: [
          "sh",
          "-c",
          `ls -A "${project}" > "${seenAtRoot}"; ls -A "${gitTemp}" > "${seenInGit}"; exec "$@"`,
          "listing",
        ],
      },
    );
    const result = yield* check(runtime, project);
    assert.deepEqual(result, { problems: [], checkedCount: 1 });
    const listed = (file: string) =>
      fs.readFileString(file).pipe(Effect.map((text) => text.split("\n").filter(Boolean)));
    assert.deepEqual(yield* listed(seenAtRoot), [".git"]);
    assert.lengthOf(
      (yield* listed(seenInGit)).filter((name) => name.startsWith(".t3-runtime-check-")),
      1,
    );
    assert.deepEqual(yield* checkFiles(project), []);
    assert.deepEqual(yield* checkFiles(gitTemp), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

// Lists each folder while the check files exist, then runs the check itself.
const listingWhileChecking = (
  listings: ReadonlyArray<{ folder: string; into: string }>,
): Partial<ProjectRuntimeConfig["exec"]> => ({
  args: [
    "sh",
    "-c",
    `${listings.map(({ folder, into }) => `ls -A "${folder}" > "${into}" 2>/dev/null;`).join(" ")} exec "$@"`,
    "listing",
  ],
});

const checkFilesListed = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file);
    return text.split("\n").filter((name) => name.startsWith(".t3-runtime-check-"));
  });

it.live("writes a linked worktree's check file at its root when no path map entry covers it", () =>
  Effect.gen(function* () {
    const { path, parent, makeLinkedWorktree, checkFiles } = yield* setup;
    const { worktree } = yield* makeLinkedWorktree;
    const seenAtRoot = path.join(parent, "seen-at-root");
    const runtime = hostRuntime({}, listingWhileChecking([{ folder: worktree, into: seenAtRoot }]));
    const result = yield* check(runtime, worktree);
    assert.deepEqual(result, { problems: [], checkedCount: 1 });
    assert.lengthOf(yield* checkFilesListed(seenAtRoot), 1);
    assert.deepEqual(yield* checkFiles(worktree), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "writes a linked worktree's check file in its main checkout's .git where the path map puts it",
  () =>
    Effect.gen(function* () {
      const { fs, path, parent, makeFolder, makeLinkedWorktree, checkFiles } = yield* setup;
      const { main, worktree } = yield* makeLinkedWorktree;
      const gitTemp = path.join(main, ".git", "t3code-tmp");
      const worktreeMount = yield* makeFolder("runtime/work/feature");
      const mainMount = path.join(yield* makeFolder("elsewhere/repos"), "main");
      yield* fs.symlink(main, mainMount);
      const seenAtRoot = path.join(parent, "seen-at-root");
      const seenInGit = path.join(parent, "seen-in-git");
      const runtime = hostRuntime(
        {
          pathMap: [
            { hostPath: worktree, runtimePath: worktreeMount },
            { hostPath: main, runtimePath: mainMount },
          ],
        },
        listingWhileChecking([
          { folder: worktree, into: seenAtRoot },
          { folder: gitTemp, into: seenInGit },
        ]),
      );
      const result = yield* check(runtime, worktree);
      assert.deepEqual(result, { problems: [], checkedCount: 1 });
      assert.deepEqual(yield* checkFilesListed(seenAtRoot), []);
      assert.lengthOf(yield* checkFilesListed(seenInGit), 1);
      assert.deepEqual(yield* checkFiles(gitTemp), []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("writes a check file for a folder below a repository's top in its .git when mapped", () =>
  Effect.gen(function* () {
    const { fs, path, parent, makeFolder, checkFiles } = yield* setup;
    const repo = yield* makeFolder("repo");
    yield* fs.makeDirectory(path.join(repo, ".git"));
    const gitTemp = path.join(repo, ".git", "t3code-tmp");
    const folder = yield* makeFolder("repo/apps/web");
    const seenInFolder = path.join(parent, "seen-in-folder");
    const seenInGit = path.join(parent, "seen-in-git");
    const runtime = hostRuntime(
      { pathMap: [{ hostPath: repo, runtimePath: repo }] },
      listingWhileChecking([
        { folder, into: seenInFolder },
        { folder: gitTemp, into: seenInGit },
      ]),
    );
    const result = yield* check(runtime, folder);
    assert.deepEqual(result, { problems: [], checkedCount: 1 });
    assert.deepEqual(yield* checkFilesListed(seenInFolder), []);
    assert.lengthOf(yield* checkFilesListed(seenInGit), 1);
    assert.deepEqual(yield* checkFiles(gitTemp), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live(
  "writes a check file for a folder below a repository's top at that folder with no path map",
  () =>
    Effect.gen(function* () {
      const { fs, path, parent, makeFolder, checkFiles } = yield* setup;
      const repo = yield* makeFolder("repo");
      yield* fs.makeDirectory(path.join(repo, ".git"));
      const folder = yield* makeFolder("repo/apps/web");
      const seenInFolder = path.join(parent, "seen-in-folder");
      const runtime = hostRuntime({}, listingWhileChecking([{ folder, into: seenInFolder }]));
      const result = yield* check(runtime, folder);
      assert.deepEqual(result, { problems: [], checkedCount: 1 });
      assert.lengthOf(yield* checkFilesListed(seenInFolder), 1);
      assert.deepEqual(yield* checkFiles(folder), []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("fails with a runtime error when exec args use a placeholder exec can't fill", () =>
  Effect.gen(function* () {
    const { makeFolder } = yield* setup;
    const project = yield* makeFolder("app");
    const error = yield* Effect.flip(
      check(hostRuntime({}, { args: ["docker", "exec", "{threadId}"] }), project),
    );
    assert.equal(error._tag, "RuntimeCommandError");
    assert.include(error.message, "{threadId}");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

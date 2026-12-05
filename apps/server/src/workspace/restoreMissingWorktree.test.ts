import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId, type Project } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { makeRestoreMissingWorktree } from "./restoreMissingWorktree.ts";

const projectId = ProjectId.make("project:restore");
const threadId = ThreadId.make("thread:restore");
const branch = "t3/child";

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-restore-" });
const layerGit = GitVcsDriver.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
// The real driver answers, so the restore reads the same refs a person's repository has.
const layerWorkflow = Layer.unwrap(
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const succeeds = (cwd: string, args: ReadonlyArray<string>) =>
      git
        .execute({ operation: "restore-test", cwd, args, allowNonZeroExit: true })
        .pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)));
    return Layer.mock(GitWorkflowService.GitWorkflowService)({
      invalidateLocalStatus: () => Effect.void,
      localStatus: ({ cwd }) =>
        succeeds(cwd, ["symbolic-ref", "--short", "--quiet", "HEAD"]).pipe(
          Effect.map((refName) => ({ refName }) as never),
        ),
      hasCommit: ({ cwd, refName }) =>
        succeeds(cwd, ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`]).pipe(
          Effect.map((commit) => commit !== null),
        ),
      isAncestor: ({ cwd, ancestor, descendant }) =>
        succeeds(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).pipe(
          Effect.map((merged) => merged !== null),
        ),
      resolveRemoteTrackingCommit: ({ cwd, refName, fallbackRemoteName }) => {
        const remoteRefName = `refs/remotes/${fallbackRemoteName}/${refName}`;
        return succeeds(cwd, ["rev-parse", "--verify", remoteRefName]).pipe(
          Effect.map((commitSha) => ({ commitSha: commitSha!, remoteRefName })),
        );
      },
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      listLocalBranchNames: (cwd) => git.listLocalBranchNames(cwd),
      pruneWorktrees: git.pruneWorktrees,
      createWorktree: git.createWorktree,
    });
  }),
).pipe(Layer.provideMerge(layerGit));

const workspaceRoot: { current: string } = { current: "" };

const layerRestore = Layer.mergeAll(
  layerWorkflow,
  Layer.mock(ProjectService.ProjectService)({
    getById: () =>
      Effect.succeedSome({
        id: projectId,
        workspaceRoot: workspaceRoot.current,
      } as unknown as Project),
  }),
  Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) }),
  Layer.mock(ServerSettings.ServerSettingsService)({
    getSettings: Effect.succeed({
      worktreesDirectory: "",
      previousWorktreesDirectories: [],
    } as never),
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const setupRepository = Effect.fn("restoreMissingWorktree.test.setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const command = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({ operation: "restore-test", cwd, args });
  const repo = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "restore-repo-" }),
  );
  const remote = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "restore-remote-" }),
  );
  yield* command(remote, ["init", "--bare", "-b", "main"]);
  yield* command(repo, ["init", "-b", "main"]);
  yield* command(repo, ["config", "user.email", "restore@example.test"]);
  yield* command(repo, ["config", "user.name", "Restore test"]);
  yield* fileSystem.writeFileString(`${repo}/tracked.txt`, "original\n");
  yield* command(repo, ["add", "."]);
  yield* command(repo, ["commit", "-m", "initial"]);
  yield* command(repo, ["remote", "add", "origin", remote]);
  yield* command(repo, ["push", "origin", "main"]);
  yield* command(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const path = yield* Path.Path;
  const worktreePath = path.join(config.worktreesDir, "shop", branch.replaceAll("/", "-"));
  yield* fileSystem.makeDirectory(path.join(config.worktreesDir, "shop"), { recursive: true });
  yield* command(repo, ["worktree", "add", "-b", branch, worktreePath]);
  yield* fileSystem.writeFileString(`${worktreePath}/tracked.txt`, "child\n");
  yield* command(worktreePath, ["commit", "-am", "child work"]);
  workspaceRoot.current = repo;
  const revParse = (refName: string) =>
    command(repo, ["rev-parse", refName]).pipe(Effect.map((result) => result.stdout.trim()));
  // Cleanup removed the worktree and its branch; the thread keeps both to resume.
  const removeCheckout = () =>
    command(repo, ["worktree", "remove", "--force", worktreePath]).pipe(
      Effect.andThen(command(repo, ["branch", "-D", branch])),
    );
  return { repo, worktreePath, command, revParse, removeCheckout };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("restoreMissingWorktree", (it) => {
  it.effect("rebuilds a removed branch from the default branch when the checkout lags", () =>
    Effect.gen(function* () {
      const { repo, worktreePath, command, revParse, removeCheckout } = yield* setupRepository();
      const restore = yield* makeRestoreMissingWorktree;
      // The branch's commits reach the default branch from elsewhere; this checkout never pulled.
      yield* command(repo, ["push", "origin", `${branch}:main`]);
      yield* command(repo, ["fetch", "origin"]);
      yield* removeCheckout();
      yield* restore({ id: threadId, projectId, worktreePath, branch });
      const defaultTip = yield* revParse("refs/remotes/origin/main");
      assert.strictEqual(yield* revParse(`refs/heads/${branch}`), defaultTip);
      assert.notStrictEqual(yield* revParse("refs/heads/main"), defaultTip);
    }).pipe(Effect.scoped, Effect.provide(layerRestore)),
  );

  it.effect("falls back to the checkout's branch when the remote default has no symref", () =>
    Effect.gen(function* () {
      const { repo, worktreePath, command, revParse, removeCheckout } = yield* setupRepository();
      const restore = yield* makeRestoreMissingWorktree;
      yield* command(repo, ["push", "origin", `${branch}:main`]);
      yield* command(repo, ["fetch", "origin"]);
      // Cleanup keeps the branch in this state, because resume can only read the checkout here.
      yield* command(repo, ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
      yield* removeCheckout();
      yield* restore({ id: threadId, projectId, worktreePath, branch });
      assert.strictEqual(
        yield* revParse(`refs/heads/${branch}`),
        yield* revParse("refs/heads/main"),
      );
      assert.notStrictEqual(
        yield* revParse(`refs/heads/${branch}`),
        yield* revParse("refs/remotes/origin/main"),
      );
    }).pipe(Effect.scoped, Effect.provide(layerRestore)),
  );

  it.effect("keeps a checkout's own commits as the base when the default branch is behind", () =>
    Effect.gen(function* () {
      const { repo, worktreePath, command, revParse, removeCheckout } = yield* setupRepository();
      const fileSystem = yield* FileSystem.FileSystem;
      const restore = yield* makeRestoreMissingWorktree;
      yield* removeCheckout();
      yield* fileSystem.writeFileString(`${repo}/tracked.txt`, "local\n");
      yield* command(repo, ["commit", "-am", "local work"]);
      yield* restore({ id: threadId, projectId, worktreePath, branch });
      assert.strictEqual(
        yield* revParse(`refs/heads/${branch}`),
        yield* revParse("refs/heads/main"),
      );
    }).pipe(Effect.scoped, Effect.provide(layerRestore)),
  );
});

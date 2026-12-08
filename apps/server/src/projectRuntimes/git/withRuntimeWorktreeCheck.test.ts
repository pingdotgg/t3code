// @effect-diagnostics nodeBuiltinImport:off - The fixture repository is built with the real git binary.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { GitCommandError, type VcsCreateWorktreeResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../../config.ts";
import { makeGitVcsDriverCore } from "../../vcs/GitVcsDriverCore.ts";
import type { CreateWorktreeOptions, GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import {
  GitRuntimeRouterSlot,
  type GitRuntimeRouter,
  type RoutedGitProject,
} from "./RuntimeGitRouter.ts";
import { withRuntimeWorktreeCheck } from "./withRuntimeWorktreeCheck.ts";

type Driver = GitVcsDriver["Service"];

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-check-test-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
    { cwd, encoding: "utf8" },
  );

const makeRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-check-" }),
  );
  const repository = path.join(base, "project");
  yield* fs.makeDirectory(repository);
  git(repository, "init", "-q", "-b", "main");
  yield* fs.writeFileString(path.join(repository, "README.md"), "# test\n");
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", "initial");
  return { base, repository, worktreePath: path.join(base, "worktrees", "feature") };
});

const routedProject = (repository: string): RoutedGitProject => ({
  projectRoot: repository,
  runtimeId: "dev" as RoutedGitProject["runtimeId"],
  runtimeName: "Devcontainer (dev)",
  gitCommonDir: `${repository}/.git`,
});

const routerFor = (project: RoutedGitProject | undefined) =>
  ({ routedProject: () => Effect.succeed(project) }) as unknown as GitRuntimeRouter;

const checked = (driver: Driver, router: GitRuntimeRouter | undefined) =>
  withRuntimeWorktreeCheck(driver).pipe(
    Effect.map(
      (createWorktree) =>
        (input: Parameters<Driver["createWorktree"]>[0], options?: CreateWorktreeOptions) =>
          createWorktree(input, options).pipe(
            Effect.provideService(GitRuntimeRouterSlot, { current: router }),
          ),
    ),
  );

const worktreeList = (repository: string) => git(repository, "worktree", "list", "--porcelain");

it.effect("passes a healthy worktree", () =>
  Effect.gen(function* () {
    const { repository, worktreePath } = yield* makeRepository;
    const driver = yield* makeGitVcsDriverCore();
    const create = yield* checked(driver, routerFor(routedProject(repository)));
    const created = yield* create({
      cwd: repository,
      refName: "main",
      newRefName: "feature/x",
      path: worktreePath,
    });
    assert.equal(created.worktree.path, worktreePath);
    assert.include(worktreeList(repository), worktreePath);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["linux", "Host path:"],
  ["darwin", "Mac path:"],
] as const)(
  "fails a worktree whose folder vanished and removes its registration on %s",
  ([platform, hostPathLabel]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { repository, worktreePath } = yield* makeRepository;
      const real = yield* makeGitVcsDriverCore();
      const driver: Driver = {
        ...real,
        createWorktree: (input, options) =>
          real
            .createWorktree(input, options)
            .pipe(
              Effect.tap((created) =>
                Effect.orDie(fs.remove(created.worktree.path, { recursive: true })),
              ),
            ),
      };
      const create = yield* checked(driver, routerFor(routedProject(repository))).pipe(
        Effect.provideService(HostProcess.Platform, platform),
      );
      const error = yield* create({
        cwd: repository,
        refName: "main",
        newRefName: "feature/x",
        path: worktreePath,
      }).pipe(Effect.flip);
      assert.instanceOf(error, GitCommandError);
      assert.equal(error.operation, "GitVcsDriver.createWorktree.runtimeCheck");
      assert.equal(error.command, "git worktree list");
      assert.include(error.detail, "Devcontainer (dev)");
      assert.include(error.detail, repository);
      assert.include(error.detail, `${hostPathLabel} ${worktreePath}`);
      assert.include(error.detail, "missing");
      assert.include(error.detail, "bind mount");
      assert.include(error.detail, "path map");
      assert.notInclude(worktreeList(repository), worktreePath);
    }).pipe(Effect.provide(layer)),
);

it.effect("creates the worktree with fastCheckout off for a routed project", () =>
  Effect.gen(function* () {
    const { repository, worktreePath } = yield* makeRepository;
    const real = yield* makeGitVcsDriverCore();
    const seen: Array<CreateWorktreeOptions | undefined> = [];
    const driver: Driver = {
      ...real,
      createWorktree: (input, options) => {
        seen.push(options);
        return real.createWorktree(input, options);
      },
    };
    const create = yield* checked(driver, routerFor(routedProject(repository)));
    yield* create(
      { cwd: repository, refName: "main", newRefName: "feature/x", path: worktreePath },
      { fastCheckout: true },
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.fastCheckout, false);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the caller's options and makes no extra git call for a host project", () =>
  Effect.gen(function* () {
    const real = yield* makeGitVcsDriverCore();
    const seen: Array<CreateWorktreeOptions | undefined> = [];
    const created: VcsCreateWorktreeResult = {
      worktree: { path: "/somewhere/feature", refName: "feature/x" },
    };
    const driver: Driver = {
      ...real,
      createWorktree: (_input, options) => {
        seen.push(options);
        return Effect.succeed(created);
      },
      execute: () => Effect.die("A host project must not run extra git"),
      removeWorktree: () => Effect.die("A host project must not remove a worktree"),
    };
    const options = { fastCheckout: true };
    const input = { cwd: "/project", refName: "main", newRefName: "feature/x", path: null };
    const withoutRouter = yield* checked(driver, undefined);
    const withHostRouter = yield* checked(driver, routerFor(undefined));
    assert.strictEqual(yield* withoutRouter(input, options), created);
    assert.strictEqual(yield* withHostRouter(input, options), created);
    assert.deepStrictEqual(seen, [options, options]);
  }).pipe(Effect.provide(layer)),
);

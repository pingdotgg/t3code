import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { removeScratchWorktree } from "./PullRequestReviewGuideService.ts";

const layer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratch-worktree-git-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({ operation: "test.git", cwd, args, timeoutMs: 10_000 });
    return result.stdout.trim();
  });

it.layer(layer)("removeScratchWorktree", (it) => {
  it.effect.each([
    { scratch: "registered" },
    { scratch: "lockedWhileInitializing" },
    { scratch: "neverRegistered" },
  ] as const)("removes only its own $scratch checkout", ({ scratch }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scratch-worktree-" });
      const workspace = `${root}/workspace`;
      yield* fs.makeDirectory(workspace);
      yield* git(workspace, ["init", "--quiet"]);
      yield* git(workspace, [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "base",
      ]);
      // A registration whose folder is gone belongs to someone else and must survive.
      const unrelated = `${root}/unrelated`;
      yield* git(workspace, ["worktree", "add", "--quiet", "--detach", unrelated]);
      yield* fs.remove(unrelated, { recursive: true });
      const path = `${root}/scratch/checkout`;
      if (scratch !== "neverRegistered") {
        yield* git(workspace, ["worktree", "add", "--quiet", "--detach", path]);
      }
      if (scratch === "lockedWhileInitializing") {
        yield* git(workspace, ["worktree", "lock", "--reason", "initializing", path]);
      }

      yield* removeScratchWorktree(yield* GitVcsDriver.GitVcsDriver, workspace, path);

      const worktrees = (yield* git(workspace, ["worktree", "list", "--porcelain"]))
        .split("\n")
        .filter((line) => line.startsWith("worktree "));
      assert.deepStrictEqual(worktrees, [`worktree ${workspace}`, `worktree ${unrelated}`]);
    }),
  );
});

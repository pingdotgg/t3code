// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive git directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { fakeBtrfs } from "./testing/fakeBtrfs.ts";
import { removeLinkedWorktree } from "./worktreeRemoval.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-removal-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const git = (cwd: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });

// A worktree that `lstat` reports as a Btrfs subvolume, and `btrfs` that acts on it.
const setup = Effect.fn(function* (options: { readonly deletes: "succeed" | "fail" }) {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = NodeFS.realpathSync(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-removal-" }),
  );
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# test\n");
  git(repo, ["add", "."]);
  git(repo, ["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-qm", "initial"]);
  const worktreePath = NodePath.join(root, "worktree");
  git(repo, ["worktree", "add", "-q", "-b", "feature", worktreePath]);

  const fake = yield* fakeBtrfs({
    directory: NodePath.join(root, "fake"),
    btrfs: "full",
    reflink: false,
  });
  fake.markSubvolume(worktreePath);
  if (options.deletes === "fail") fake.failDeletes();
  const driver = yield* makeGitVcsDriverCore();
  const remove = (force: boolean) =>
    removeLinkedWorktree({
      operation: "test.removeWorktree",
      cwd: repo,
      worktreePath,
      force,
      execute: driver.execute,
      run: (args, cwd) => driver.execute({ operation: "test.removeWorktree", cwd, args }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fake.fileSystem),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, fake.env),
    );
  const registered = () => git(repo, ["worktree", "list", "--porcelain"]).includes(worktreePath);
  return { worktreePath, fake, remove, registered };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "removeLinkedWorktree on a Btrfs subvolume",
  () => {
    it.effect.each([{ deletes: "succeed" }, { deletes: "fail" }] as const)(
      "removes the worktree when deleting the subvolume would $deletes",
      ({ deletes }) =>
        Effect.gen(function* () {
          const fixture = yield* setup({ deletes });
          yield* fixture.remove(false);
          assert.include(fixture.fake.commands(), `btrfs subvolume delete ${fixture.worktreePath}`);
          assert.isFalse(NodeFS.existsSync(fixture.worktreePath));
          assert.isFalse(fixture.registered());
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("refuses a worktree with untracked files before deleting anything", () =>
      Effect.gen(function* () {
        const fixture = yield* setup({ deletes: "succeed" });
        NodeFS.writeFileSync(NodePath.join(fixture.worktreePath, "draft.txt"), "new work\n");
        const result = yield* Effect.result(fixture.remove(false));
        assert.equal(result._tag, "Failure");
        assert.deepStrictEqual(fixture.fake.commands(), []);
        assert.isTrue(NodeFS.existsSync(NodePath.join(fixture.worktreePath, "draft.txt")));
        assert.isTrue(fixture.registered());
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  },
);

import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  withGitActionLease,
  withGitCheckoutLease,
  withTurnStartLease,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("serializes workspace leases across symlinked parent paths", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-lease-symlink-" });
      const realParent = path.join(root, "real");
      const linkedParent = path.join(root, "link");
      const realWorktree = path.join(realParent, "worktree");
      const linkedWorktree = path.join(linkedParent, "worktree");
      yield* fileSystem.makeDirectory(realWorktree, { recursive: true });
      yield* fileSystem.symlink(realParent, linkedParent);

      const checkoutEntered = yield* Deferred.make<void>();
      const actionEntered = yield* Deferred.make<void>();
      const { checkout, action } = yield* withWorkspaceLease(
        linkedWorktree,
        Effect.gen(function* () {
          const checkout = yield* withGitCheckoutLease(
            realWorktree,
            Deferred.succeed(checkoutEntered, undefined),
          ).pipe(Effect.forkChild({ startImmediately: true }));
          const action = yield* withGitActionLease(realWorktree, () =>
            Deferred.succeed(actionEntered, undefined),
          ).pipe(Effect.forkChild({ startImmediately: true }));
          assert.isFalse(yield* Deferred.isDone(checkoutEntered));
          assert.isFalse(yield* Deferred.isDone(actionEntered));
          return { checkout, action };
        }),
      );
      yield* Fiber.join(checkout);
      yield* Fiber.join(action);
      assert.isTrue(yield* Deferred.isDone(checkoutEntered));
      assert.isTrue(yield* Deferred.isDone(actionEntered));

      const missingReal = path.join(realParent, "missing");
      const missingLinked = path.join(linkedParent, "missing");
      const turnEntered = yield* Deferred.make<void>();
      const turn = yield* withWorkspaceLease(
        missingLinked,
        Effect.gen(function* () {
          const turn = yield* withTurnStartLease(
            missingReal,
            Deferred.succeed(turnEntered, undefined),
          ).pipe(Effect.forkChild({ startImmediately: true }));
          assert.isFalse(yield* Deferred.isDone(turnEntered));
          return turn;
        }),
      );
      yield* Fiber.join(turn);
      assert.isTrue(yield* Deferred.isDone(turnEntered));
    }).pipe(Effect.scoped),
  );

  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});

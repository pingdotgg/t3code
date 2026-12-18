import { assert, it } from "@effect/vitest";
import { GitCommandError, type GitManagerServiceError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { withTurnStartLease } from "../workspace/workspaceLease.ts";
import { gitManagerTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const baseGitLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const workflowGitOnlyLayer = GitWorkflowService.layerGitOnly.pipe(
  Layer.provide(VcsDriverRegistry.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(baseGitLayer),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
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
    }).pipe(Effect.scoped, Effect.provide(workflowGitOnlyLayer)),
  );

  it.effect(
    "runs beforeCheckout inside the checkout lease for switchRef, createRef, and local PR checkout",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-checkout-lease-",
        });
        const cwd = yield* fileSystem.realPath(tempRoot);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const args of [
          ["init", "-b", "main"],
          ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
          ["branch", "feature"],
        ]) {
          yield* driver.execute({ operation: "test.setupRepo", cwd, args });
        }

        let managerCalled = false;
        const workflowLayer = GitWorkflowService.layer.pipe(
          Layer.provide(
            gitManagerTestLayer({
              preparePullRequestThread: () =>
                Effect.sync(() => {
                  managerCalled = true;
                  return Effect.die("unexpected preparePullRequestThread call");
                }).pipe(Effect.flatten),
            }),
          ),
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(baseGitLayer),
        );

        yield* Effect.gen(function* () {
          const workflow = yield* GitWorkflowService.GitWorkflowService;
          const runCase = <A>(
            operation: string,
            execute: (
              beforeCheckout: Effect.Effect<void, GitCommandError>,
            ) => Effect.Effect<A, GitManagerServiceError>,
          ) =>
            Effect.gen(function* () {
              let busy = false;
              const checked = yield* Deferred.make<void>();
              const beforeCheckout = Effect.gen(function* () {
                yield* Deferred.succeed(checked, undefined);
                if (busy) {
                  return yield* new GitCommandError({
                    operation,
                    command: "git checkout",
                    cwd,
                    detail: "checkout busy",
                  });
                }
              });

              const fiber = yield* withTurnStartLease(
                cwd,
                Effect.gen(function* () {
                  const pending = yield* execute(beforeCheckout).pipe(
                    Effect.flip,
                    Effect.forkChild({ startImmediately: true }),
                  );
                  yield* Effect.yieldNow;
                  assert.isFalse(yield* Deferred.isDone(checked));
                  busy = true;
                  return pending;
                }),
              );

              const error = yield* Fiber.join(fiber);
              assert.instanceOf(error, GitCommandError);
              assert.equal(error.operation, operation);
            });

          yield* runCase("switchRef", (beforeCheckout) =>
            workflow.switchRef({ cwd, refName: "feature" }, { beforeCheckout }),
          );
          assert.equal(yield* workflow.currentBranch(cwd), "main");

          yield* runCase("createRef", (beforeCheckout) =>
            workflow.createRef({ cwd, refName: "new-branch", switchRef: true }, { beforeCheckout }),
          );
          assert.equal(yield* workflow.currentBranch(cwd), "main");
          assert.isFalse(yield* workflow.hasRefNamed({ cwd, refName: "new-branch" }));

          yield* runCase("preparePullRequestThread", (beforeCheckout) =>
            workflow.preparePullRequestThread(
              { cwd, reference: "#42", mode: "local" },
              { beforeCheckout },
            ),
          );
          assert.isFalse(managerCalled);
        }).pipe(Effect.provide(workflowLayer));
      }).pipe(Effect.scoped, Effect.provide(workflowGitOnlyLayer)),
  );
});

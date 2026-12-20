import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("rechecks the automatic-pull policy before updating the checkout", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-late-pull-guard-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const origin = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-late-pull-origin-" });
      const git = (args: string[]) =>
        driver.execute({ operation: "test.latePullGuard", cwd, args });
      yield* driver.execute({
        operation: "test.latePullGuardInitOrigin",
        cwd: origin,
        args: ["init", "--bare", "-b", "main"],
      });
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "base"],
        ["switch", "-c", "fixture-upstream"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "ahead"],
        ["remote", "add", "origin", origin],
        ["push", "origin", "HEAD:refs/heads/main"],
        ["switch", "main"],
        ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
        ["branch", "--set-upstream-to", "origin/main", "main"],
      ]) {
        yield* git(args);
      }
      const before = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      const upstream = (yield* git(["rev-parse", "refs/remotes/origin/main"])).stdout.trim();
      assert.notEqual(before, upstream);
      const disabled = yield* workflow.autoPullDefaultBranch(cwd, "main", Effect.succeed(false));
      assert.equal(
        (yield* git(["rev-parse", "HEAD"])).stdout.trim(),
        before,
        "disabled pull changed HEAD",
      );
      assert.equal(disabled, "background-policy-disabled");

      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let backgroundEnabled = true;
      const beforeWrite = Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        return backgroundEnabled;
      });
      const pull = yield* workflow
        .autoPullDefaultBranch(cwd, "main", beforeWrite)
        .pipe(Effect.forkScoped);

      yield* Deferred.await(entered);
      backgroundEnabled = false;
      yield* Deferred.succeed(release, undefined);
      assert.equal(yield* Fiber.join(pull), "background-policy-disabled");
      assert.equal((yield* git(["rev-parse", "HEAD"])).stdout.trim(), before);

      yield* workflow.autoPullDefaultBranch(cwd, "main", Effect.succeed(true));
      assert.equal(
        (yield* git(["rev-parse", "HEAD"])).stdout.trim(),
        upstream,
        "enabled pull did not fast-forward",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-late-pull-guard-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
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

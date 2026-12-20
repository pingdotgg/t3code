import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";

const unexpectedGitManager = (method: string) => () =>
  Effect.die(new Error(`Unexpected call to GitManager.${method}`));

const layerUnusedGitManager = Layer.succeed(
  GitManager.GitManager,
  GitManager.GitManager.of({
    listRefs: unexpectedGitManager("listRefs"),
    createWorktree: unexpectedGitManager("createWorktree"),
    updateWorktreeSubmodules: unexpectedGitManager("updateWorktreeSubmodules"),
    status: unexpectedGitManager("status"),
    localStatus: unexpectedGitManager("localStatus"),
    remoteStatus: unexpectedGitManager("remoteStatus"),
    branchPullRequest: unexpectedGitManager("branchPullRequest"),
    commitPullRequest: unexpectedGitManager("commitPullRequest"),
    checkedOutPullRequest: unexpectedGitManager("checkedOutPullRequest"),
    pullRequestDetail: unexpectedGitManager("pullRequestDetail"),
    pullRequestRead: unexpectedGitManager("pullRequestRead"),
    invalidateLocalStatus: () => Effect.void,
    invalidateRemoteStatus: () => Effect.void,
    invalidateStatus: () => Effect.void,
    resolvePullRequest: unexpectedGitManager("resolvePullRequest"),
    preparePullRequestThread: unexpectedGitManager("preparePullRequestThread"),
    runStackedAction: unexpectedGitManager("runStackedAction"),
    createPullRequest: unexpectedGitManager("createPullRequest"),
    subscribePullRequestStateChanges: Effect.die(
      new Error("Unexpected call to GitManager.subscribePullRequestStateChanges"),
    ),
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("skips status detection for removed checkouts and retries after restoration", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-status-missing-" });
      const cwd = `${parent}/checkout`;
      let detections = 0;
      yield* Effect.gen(function* () {
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          assert.isFalse((yield* workflow.status({ cwd })).isRepo);
          assert.isFalse((yield* workflow.localStatus({ cwd })).isRepo);
          assert.isNull(yield* workflow.currentBranch(cwd));
          assert.isNull(yield* workflow.remoteStatus({ cwd }));
        }
        assert.equal(detections, 0);
        yield* fs.makeDirectory(cwd);
        assert.isFalse((yield* workflow.localStatus({ cwd })).isRepo);
        assert.equal(detections, 1);
      }).pipe(
        Effect.provide(
          GitWorkflowService.layer.pipe(
            Layer.provide(
              Layer.effect(
                VcsDriverRegistry.VcsDriverRegistry,
                Effect.map(VcsDriverRegistry.VcsDriverRegistry, (real) =>
                  VcsDriverRegistry.VcsDriverRegistry.of({
                    ...real,
                    detect: () =>
                      Effect.sync(() => {
                        detections += 1;
                        return null;
                      }),
                  }),
                ),
              ).pipe(
                Layer.provide(VcsDriverRegistry.layer),
                Layer.provide(VcsProjectConfig.layer),
                Layer.provide(VcsProcess.layer),
                Layer.provide(
                  ServerConfig.layerTest(process.cwd(), { prefix: "t3-status-missing-" }),
                ),
              ),
            ),
            Layer.provide(layerUnusedGitManager),
            Layer.provide(
              GitVcsDriver.layer.pipe(
                Layer.provide(VcsProcess.layer),
                Layer.provide(
                  ServerConfig.layerTest(process.cwd(), { prefix: "t3-status-missing-" }),
                ),
              ),
            ),
          ),
        ),
      );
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

  it.effect("marks currentBranch and its git probe spans as routine", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-current-branch-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({ operation: "test.initRepo", cwd, args: ["init", "-b", "main"] });

      const ended: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            ended.push(span);
          };
          return span;
        },
      });

      const branch = yield* workflow.currentBranch(cwd).pipe(Effect.withTracer(tracer));
      assert.equal(branch, "main");

      const currentBranchSpans = ended.filter(
        (span) => span.name === "GitWorkflowService.currentBranch",
      );
      const serviceSpan = currentBranchSpans.find((span) => !span.attributes.has("git.operation"));
      const gitExecuteSpan = currentBranchSpans.find(
        (span) => span.attributes.get("git.operation") === "GitWorkflowService.currentBranch",
      );
      assert.isDefined(serviceSpan);
      assert.equal(serviceSpan?.attributes.get("t3.trace.routine"), true);
      assert.isDefined(gitExecuteSpan);
      assert.equal(gitExecuteSpan?.attributes.get("t3.trace.routine"), true);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-current-branch-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("reads head branch and repository flag with one detection probe", () => {
    const detections = { count: 0 };
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-head-branch-" });
      const nonRepo = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-head-branch-nonrepo-",
      });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({ operation: "test.initRepo", cwd, args: ["init", "-b", "main"] });
      yield* driver.execute({
        operation: "test.commit",
        cwd,
        args: [
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "commit",
          "--allow-empty",
          "-m",
          "init",
        ],
      });

      detections.count = 0;
      assert.deepEqual(yield* workflow.headBranch(cwd), { refName: "main", isRepo: true });
      assert.equal(detections.count, 1);

      yield* driver.execute({
        operation: "test.detach",
        cwd,
        args: ["checkout", "--detach", "HEAD"],
      });
      detections.count = 0;
      assert.deepEqual(yield* workflow.headBranch(cwd), { refName: null, isRepo: true });
      assert.equal(detections.count, 1);

      detections.count = 0;
      assert.deepEqual(yield* workflow.headBranch(nonRepo), { refName: null, isRepo: false });
      assert.equal(detections.count, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(
            Layer.effect(
              VcsDriverRegistry.VcsDriverRegistry,
              Effect.map(VcsDriverRegistry.VcsDriverRegistry, (real) =>
                VcsDriverRegistry.VcsDriverRegistry.of({
                  ...real,
                  detect: (input) =>
                    Effect.sync(() => {
                      detections.count += 1;
                    }).pipe(Effect.andThen(real.detect(input))),
                }),
              ),
            ).pipe(
              Layer.provide(VcsDriverRegistry.layer),
              Layer.provide(VcsProjectConfig.layer),
              Layer.provide(VcsProcess.layer),
              Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-head-branch-" })),
            ),
          ),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-head-branch-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  });
});

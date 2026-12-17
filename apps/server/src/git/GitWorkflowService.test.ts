import * as GitManager from "./GitManager.ts";
import * as CiMonitor from "../ci/CiMonitor.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { ProjectId } from "@t3tools/contracts";
import { assert, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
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
  it.effect("regenerates and saves the selected change request title and description", () => {
    const pullRequest = {
      number: 42,
      title: "Existing title",
      url: "https://gitlab.com/group/subgroup/repo/-/merge_requests/42",
      baseBranch: "release",
      headBranch: "feature",
      state: "open" as const,
    };
    const update = vi.fn(() => Effect.void);
    const invalidate = vi.fn(() => Effect.void);
    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const result = yield* workflow.regeneratePullRequestDescription({
        cwd: "/repo",
        projectId: ProjectId.make("project"),
        reference: pullRequest.url,
      });
      expect(result).toEqual({ pullRequest: { ...pullRequest, title: "Fresh title" } });
      expect(update).toHaveBeenCalledExactlyOnceWith({
        projectId: "project",
        host: "gitlab.com",
        repository: "group/subgroup/repo",
        number: 42,
        title: "Fresh title",
        body: "Fresh description from branch changes",
      });
      expect(invalidate).toHaveBeenCalledExactlyOnceWith("/repo");
    }).pipe(
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(CiMonitor.CiMonitor)({
              recordPush: () => Effect.void,
              withPublication: (_cwd, effect) => effect,
            }),
          ),
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () =>
                SourceControlRateLimit.Interactive.pipe(
                  Effect.tap((interactive) => Effect.sync(() => expect(interactive).toBe(true))),
                  Effect.as({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
                ),
            }),
          ),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
          Layer.provide(
            Layer.mock(GitManager.GitManager)({
              generatePullRequestDescription: () =>
                Effect.succeed({
                  pullRequest,
                  title: "Fresh title",
                  body: "Fresh description from branch changes",
                }),
              invalidateRemoteStatus: invalidate,
            }),
          ),
          Layer.provide(Layer.mock(PullRequestService.PullRequestService)({ update })),
        ),
      ),
    );
  });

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

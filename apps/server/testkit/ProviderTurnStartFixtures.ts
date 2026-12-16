import { SourceControlProviderError, SourceControlProviderKind } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../src/config.ts";
import * as GitManager from "../src/git/GitManager.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../src/vcs/VcsProjectConfig.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as SourceControlProviderRegistry from "../src/sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as BackgroundCompactionService from "../src/orchestration-v2/BackgroundCompactionService.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitWorkflow from "../src/git/GitWorkflowService.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";

// No project in these tests tracks a repository, so no thread works in a task folder.
export const layerNoTaskFolders = Layer.merge(
  Layer.mock(TaskFolders.TaskFolders)({
    plan: () => Effect.succeed(null),
    find: () => Effect.succeed(null),
  }),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
  }),
);

export const layer = Layer.mergeAll(
  BackgroundCompactionService.layer,
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
    runForThread: () => Effect.succeed({ status: "no-script" }),
  }),
  layerNoTaskFolders,
  Layer.mock(GitWorkflow.GitWorkflowService)({
    pruneWorktrees: () => Effect.void,
    createWorktree: () => Effect.succeed({} as never),
  }),
  Layer.mock(ProjectService.ProjectService)({
    getById: () => Effect.succeedNone,
  }),
);

// Keep repository detection, branch selection and worktree creation on the real Git path.
export const makeLayerRealGit = (newWorktreesMainBranchOnly = true) =>
  GitWorkflow.layer.pipe(
    Layer.provide(GitManager.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.undefined,
          resolve: ({ cwd }) =>
            Effect.fail(
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("unknown"),
                operation: "resolve",
                cwd,
                detail: "No source control provider in tests",
              }),
            ),
        }),
        Layer.mock(TextGeneration.TextGeneration)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectStore.ProjectStoreV2)({}),
        Layer.mock(PullRequestService.PullRequestService)({}),
        ServerSettings.layerTest({ newWorktreesMainBranchOnly }),
      ),
    ),
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-recreate-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

export const layerRealGit = makeLayerRealGit();

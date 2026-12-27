import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type RuntimeMode,
  type ProviderInteractionMode,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  decodeJsonReply,
  fromRunner,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as Projects from "../project/ProjectService.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequests from "../pullRequest/PullRequestService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatus from "../vcs/VcsStatusBroadcaster.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import * as SourceControl from "./SourceControlMcpService.ts";

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "source-control-mcp",
  settings: { createFeatureBranchOnMain: false },
  adapterRegistry: Layer.unwrap(
    Effect.sync(() =>
      ProviderAdapterRegistry.layerSingle(
        McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          model: "test-model",
          cwd: "/tmp",
          capabilities: CodexProviderCapabilities,
          turns: [],
        }),
      ),
    ),
  ),
});
const layerReviewStores = Layer.mergeAll(
  PullRequestFilesViewed.layer,
  PullRequestReadCache.layer,
  PullRequestProviderRegistry.layer,
  SourceControlRateLimit.layer,
).pipe(Layer.provideMerge(layerBase));
const layerReviews = PullRequests.layer.pipe(Layer.provideMerge(layerReviewStores));
const layerWriter = Layer.succeed(
  TextGeneration.TextGeneration,
  fromRunner("source-control-test", (request) => {
    expect(request.operation).toBe("generateCommitMessage");
    return decodeJsonReply(
      request,
      "source-control-test",
      JSON.stringify({ subject: "fix: migrate API", body: "Upgrade clients before deployment." }),
    );
  }),
);
const layerGit = GitManager.layer.pipe(
  Layer.provide(layerWriter),
  Layer.provideMerge(layerReviews),
);
const layerWorkflow = GitWorkflow.layer.pipe(Layer.provideMerge(layerGit));
const layerBackgroundPolicy = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
  Layer.provide(layerBase),
);
const layerStatus = VcsStatus.layer.pipe(
  Layer.provide(layerBackgroundPolicy),
  Layer.provideMerge(layerWorkflow),
);
const layerService = SourceControl.layer.pipe(Layer.provideMerge(layerStatus));
const layer = McpHttpServer.layerSourceControlToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(layerService),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

const prepare = Effect.fn("test.sourceControlRepository")(function* (
  options: {
    runtimeMode?: RuntimeMode;
    interactionMode?: ProviderInteractionMode;
    worktree?: boolean;
  } = {},
) {
  const projectRoot = yield* checkpointWorkspace("source-control-mcp");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const run = (cwd: string, args: readonly string[]) =>
    git.execute({ cwd, args, operation: "SourceControlMcpService.test" });
  yield* run(projectRoot, ["branch", "-M", "main"]);
  const remote = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-remote-" });
  yield* run(remote, ["init", "--bare", "--initial-branch=main", "--template="]);
  yield* run(projectRoot, ["remote", "add", "origin", remote]);
  yield* run(projectRoot, ["push", "-u", "origin", "main"]);
  yield* run(projectRoot, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  let cwd = projectRoot;
  if (options.worktree) {
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-worktree-" });
    cwd = path.join(directory, "checkout");
    yield* run(projectRoot, ["worktree", "add", "-b", "feature/change", cwd]);
  } else {
    yield* run(cwd, ["switch", "-c", "feature/change"]);
  }
  yield* fs.writeFileString(path.join(cwd, "api.ts"), "export const version = 2;\n");
  yield* fs.writeFileString(path.join(cwd, "other.ts"), "export const unrelated = true;\n");
  const projects = yield* Projects.ProjectService;
  const suffix = path.basename(projectRoot);
  const project = yield* projects.create({
    commandId: CommandId.make(`create-project:${suffix}`),
    projectId: ProjectId.make(`source-control-project:${suffix}`),
    title: "Source control",
    workspaceRoot: projectRoot,
  });
  const threadId = ThreadId.make(`source-control-thread:${suffix}`);
  const instanceId = ProviderInstanceId.make("codex");
  const engine = yield* Orchestrator.OrchestratorV2;
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-thread:${suffix}`),
    threadId,
    projectId: project.id,
    title: "Migration",
    modelSelection: { instanceId, model: "test-model" },
    runtimeMode: options.runtimeMode ?? "full-access",
    interactionMode: options.interactionMode ?? "default",
    branch: "feature/change",
    worktreePath: options.worktree ? cwd : null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* engine.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`start-thread:${suffix}`),
    threadId,
    messageId: MessageId.make(`migration-request:${suffix}`),
    text: "Commit the migration",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("local"),
    requestNamespace: "source-control-mcp",
    issuedAt: 0,
    client: undefined,
    capabilities: new Set(["worktree", "pull-requests"]),
    thread: { threadId, providerSessionId: "test-session", providerInstanceId: instanceId },
  };
  return { cwd, projectRoot, remote, scope, run, engine, threadId };
});

it.layer(layer)("Git MCP actions", (it) => {
  it.effect.each([false, true])(
    "creates a single generated commit in the calling checkout (worktree: %s)",
    (worktree) =>
      Effect.gen(function* () {
        const h = yield* prepare({ worktree });
        const service = yield* SourceControl.SourceControlMcpService;
        const output = yield* service.action(h.scope, {
          action: "commit_push",
          instructions: "Explain the migration.",
          filePaths: ["api.ts"],
        });
        expect(output.commit.status).toBe("created");
        expect(output.push.status).toBe("pushed");
        expect((yield* h.run(h.cwd, ["log", "--format=%s", "main..HEAD"])).stdout.trim()).toBe(
          "fix: migrate API",
        );
        expect((yield* h.run(h.cwd, ["status", "--porcelain"])).stdout.trim()).toBe("?? other.ts");
        const head = (yield* h.run(h.cwd, ["rev-parse", "HEAD"])).stdout.trim();
        expect(
          (yield* h.run(h.cwd, [
            "--git-dir",
            h.remote,
            "rev-parse",
            "refs/heads/feature/change",
          ])).stdout.trim(),
        ).toBe(head);
        expect((yield* h.engine.getThreadShell(h.threadId))?.branch).toBe("feature/change");
      }).pipe(Effect.scoped),
  );
  it.effect.each([
    { runtimeMode: "approval-required" as const },
    { runtimeMode: "auto-accept-edits" as const },
    { runtimeMode: "auto" as const },
    { interactionMode: "plan" as const },
  ])("rejects Git writes that bypass caller modes: %j", (options) =>
    Effect.gen(function* () {
      const h = yield* prepare(options);
      const service = yield* SourceControl.SourceControlMcpService;
      const head = (yield* h.run(h.cwd, ["rev-parse", "HEAD"])).stdout;
      const error = yield* service.action(h.scope, { action: "commit_push_pr" }).pipe(Effect.flip);
      expect(error.code).toBe("capability_denied");
      expect((yield* h.run(h.cwd, ["rev-parse", "HEAD"])).stdout).toBe(head);
    }).pipe(Effect.scoped),
  );
  it.effect.each(["commit", "commit_push_pr"] as const)("checks capabilities for %s", (action) =>
    Effect.gen(function* () {
      const h = yield* prepare();
      const service = yield* SourceControl.SourceControlMcpService;
      const capabilities = action === "commit" ? new Set<never>() : new Set(["worktree"] as const);
      const head = (yield* h.run(h.cwd, ["rev-parse", "HEAD"])).stdout;
      expect(
        (yield* service.action({ ...h.scope, capabilities }, { action }).pipe(Effect.flip)).code,
      ).toBe("capability_denied");
      expect(
        (yield* service
          .stack({ ...h.scope, capabilities: new Set(["worktree"]) }, { action: "update" })
          .pipe(Effect.flip)).code,
      ).toBe("capability_denied");
      expect((yield* h.run(h.cwd, ["rev-parse", "HEAD"])).stdout).toBe(head);
    }).pipe(Effect.scoped),
  );
  it.effect(
    "retains failed progress and preserves files when the commit hook rejects changes",
    () =>
      Effect.gen(function* () {
        const h = yield* prepare();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const hooks = yield* fs.makeTempDirectoryScoped({ prefix: "t3-source-control-hooks-" });
        const hook = path.join(hooks, "pre-commit");
        yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
        yield* fs.chmod(hook, 0o755);
        yield* h.run(h.cwd, ["config", "core.hooksPath", hooks]);
        const head = (yield* h.run(h.cwd, ["rev-parse", "HEAD"])).stdout;
        const service = yield* SourceControl.SourceControlMcpService;
        const error = yield* service
          .action(h.scope, {
            action: "commit",
            commitMessage: "fix: migrate API",
            filePaths: ["api.ts"],
          })
          .pipe(Effect.flip);
        expect(error.code).toBe("orchestration_error");
        const workflow = yield* GitWorkflow.GitWorkflowService;
        expect(
          Option.getOrNull(
            yield* workflow.subscribeWorkflowProgress({ cwd: h.cwd }).pipe(Stream.runHead),
          ),
        ).toMatchObject({ state: "failed" });
        expect((yield* h.run(h.cwd, ["rev-parse", "HEAD"])).stdout).toBe(head);
        expect(yield* fs.readFileString(path.join(h.cwd, "api.ts"))).toBe(
          "export const version = 2;\n",
        );
        expect(yield* fs.readFileString(path.join(h.cwd, "other.ts"))).toBe(
          "export const unrelated = true;\n",
        );
        expect((yield* service.status(h.scope)).status.hasWorkingTreeChanges).toBe(true);
      }).pipe(Effect.scoped),
  );
  it.effect("omits rewrite tools and rejects checkout overrides and splitting", () =>
    Effect.gen(function* () {
      const h = yield* prepare();
      const server = yield* McpServer.McpServer;
      const names = server.tools.map(({ tool }) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining(["t3_git_action", "t3_git_status", "t3_git_stack", "t3_git_pull"]),
      );
      expect(names).not.toContain("t3_git_rewrite_commits");
      expect(names).not.toContain("t3_git_regenerate_change_request");
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "test", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
        getClient: Effect.die("unused"),
      });
      for (const extra of [
        { cwd: "/other/checkout", threadId: "other-thread" },
        { splitCommits: true },
      ]) {
        const rejected = yield* server
          .callTool({ name: "t3_git_action", arguments: { action: "commit_push_pr", ...extra } })
          .pipe(
            Effect.provideService(McpInvocationContext, h.scope),
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.flip,
          );
        expect(rejected).toMatchObject({ code: -32602 });
      }
      const result = yield* server
        .callTool({
          name: "t3_git_action",
          arguments: {
            action: "commit",
            commitMessage: "fix: migrate API",
            filePaths: ["api.ts"],
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext, h.scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).not.toBe(true);
      expect((yield* h.run(h.cwd, ["log", "--format=%s", "main..HEAD"])).stdout.trim()).toBe(
        "fix: migrate API",
      );
    }).pipe(Effect.scoped),
  );
});

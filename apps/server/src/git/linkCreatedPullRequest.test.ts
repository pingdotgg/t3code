import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type GitRunStackedActionResult,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { repositoryIdentityResolverTestLayer } from "../../testkit/PullRequestFixtures.ts";
import { createdPullRequestKey, linkCreatedPullRequest } from "./linkCreatedPullRequest.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const projectIdentity: RepositoryIdentity = {
  canonicalKey: "github.acme.test/platform/api",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.acme.test:Platform/API.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "Platform/API",
  owner: "Platform",
  name: "API",
};

const trackedIdentity: RepositoryIdentity = {
  ...projectIdentity,
  canonicalKey: "github.acme.test/platform/tracked",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.acme.test:Platform/Tracked.git",
  },
  displayName: "Platform/Tracked",
  name: "Tracked",
};

function prResult(pr: GitRunStackedActionResult["pr"]): Pick<GitRunStackedActionResult, "pr"> {
  return { pr };
}

function makeTestLayer() {
  const databaseLayer = Layer.fresh(SqlitePersistence.layerMemory);
  const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
    normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
    resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
      Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
  });
  const layerIdentities = repositoryIdentityResolverTestLayer((cwd) =>
    Effect.succeed(
      cwd === "/workspace/project"
        ? projectIdentity
        : cwd === "/work/tracked"
          ? trackedIdentity
          : null,
    ),
  );
  const layerFavicon = Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: () => Effect.succeed(null),
  });
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "link-created-pr" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  );
  const layerProjects = RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(layerIdentities),
    Layer.provideMerge(layerFavicon),
    Layer.provideMerge(databaseLayer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "link-created-pr-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Layer.mergeAll(layerOrchestrator, layerProjects);
}

describe("linkCreatedPullRequest", () => {
  it.effect("links a created pull request to the thread with source created", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;

      yield* projects.create({
        commandId: CommandId.make("command:project:create"),
        projectId: PROJECT_ID,
        title: "Project",
        workspaceRoot: "/workspace/project",
      });
      yield* enrichment.readRepositoryIdentity("/workspace/project");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:thread:create"),
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      yield* linkCreatedPullRequest({
        threadId: THREAD_ID,
        result: prResult({
          status: "created",
          number: 42,
          url: "https://github.com/t3tools/t3code/pull/42",
        }),
        cwd: "/work/project",
        commandId: Effect.succeed(CommandId.make("server:pr-created-link:1")),
      });
      // An unreadable URL is keyed by the repository the action ran in, not the project's.
      yield* linkCreatedPullRequest({
        threadId: THREAD_ID,
        result: prResult({ status: "created", number: 7, url: "https://ghe.internal/x/7" }),
        cwd: "/work/tracked",
        commandId: Effect.succeed(CommandId.make("server:pr-created-link:2")),
      });

      const linked = (yield* orchestrator.getThreadShell(THREAD_ID))?.pullRequests ?? [];
      expect(linked.map((pr) => pr.repository)).toEqual(["t3tools/t3code", "platform/tracked"]);
      expect(linked[0]).toMatchObject({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 42,
        url: "https://github.com/t3tools/t3code/pull/42",
        source: "created",
      });
      expect(linked[1]).toMatchObject({
        host: "github.acme.test",
        repository: "platform/tracked",
        number: 7,
        url: "https://ghe.internal/x/7",
        source: "created",
      });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it("keeps a non-default port in the created pull request's host", () => {
    expect(
      createdPullRequestKey(
        prResult({
          status: "created",
          number: 7,
          url: "http://forge.example:3000/acme/web/pulls/7",
        }),
        null,
      ),
    ).toEqual({
      host: "forge.example:3000",
      repository: "acme/web",
      number: 7,
      url: "http://forge.example:3000/acme/web/pulls/7",
    });
  });

  it.effect("skips unneeded lookups when no PR is created or the URL already parses", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

      yield* projects.create({
        commandId: CommandId.make("command:project:create"),
        projectId: PROJECT_ID,
        title: "Project",
        workspaceRoot: "/workspace/project",
      });
      yield* enrichment.readRepositoryIdentity("/workspace/project");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:thread:create"),
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const runCounted = (
        input: Parameters<typeof linkCreatedPullRequest>[0],
      ): Effect.Effect<{ thread: number; project: number; identity: number }> => {
        const counts = { thread: 0, project: 0, identity: 0 };
        return linkCreatedPullRequest(input).pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, {
            ...orchestrator,
            getThreadShell: (threadId) => {
              counts.thread += 1;
              return orchestrator.getThreadShell(threadId);
            },
          }),
          Effect.provideService(ProjectService.ProjectService, {
            ...projects,
            getShell: (projectId) => {
              counts.project += 1;
              return projects.getShell(projectId);
            },
          }),
          Effect.provideService(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            ...identities,
            resolve: (cwd) => {
              counts.identity += 1;
              return identities.resolve(cwd);
            },
          }),
          Effect.as(counts),
        );
      };

      let commandIdCalls = 0;
      const unusedCommandId = () =>
        Effect.sync(() => {
          commandIdCalls += 1;
          return CommandId.make(`server:pr-created-link:unused-${commandIdCalls}`);
        });

      expect(
        yield* runCounted({
          threadId: THREAD_ID,
          result: prResult({ status: "skipped_not_requested" }),
          cwd: "/work/project",
          commandId: unusedCommandId(),
        }),
      ).toEqual({ thread: 0, project: 0, identity: 0 });

      expect(
        yield* runCounted({
          threadId: THREAD_ID,
          result: prResult({ status: "created", url: "https://github.com/t3tools/t3code/pull/9" }),
          cwd: "/work/project",
          commandId: unusedCommandId(),
        }),
      ).toEqual({ thread: 0, project: 0, identity: 0 });

      expect(
        yield* runCounted({
          threadId: THREAD_ID,
          result: prResult({ status: "opened_existing", number: 9 }),
          cwd: "/work/project",
          commandId: unusedCommandId(),
        }),
      ).toEqual({ thread: 0, project: 0, identity: 0 });

      expect(
        yield* runCounted({
          threadId: THREAD_ID,
          result: prResult({
            status: "created",
            number: 42,
            url: "https://github.com/t3tools/t3code/pull/42",
          }),
          cwd: "/work/project",
          commandId: Effect.succeed(CommandId.make("server:pr-created-link:counted-1")),
        }),
      ).toEqual({ thread: 1, project: 0, identity: 0 });

      expect(
        yield* runCounted({
          threadId: ThreadId.make("missing-thread"),
          result: prResult({
            status: "opened_existing",
            number: 42,
            url: "https://github.com/t3tools/t3code/pull/42",
          }),
          cwd: "/work/project",
          commandId: unusedCommandId(),
        }),
      ).toEqual({ thread: 1, project: 0, identity: 0 });

      expect(commandIdCalls).toBe(0);

      expect(
        yield* runCounted({
          threadId: THREAD_ID,
          result: prResult({ status: "created", number: 7, url: "https://ghe.internal/x/7" }),
          cwd: "/work/tracked",
          commandId: Effect.succeed(CommandId.make("server:pr-created-link:counted-2")),
        }),
      ).toEqual({ thread: 1, project: 0, identity: 1 });

      expect(
        yield* runCounted({
          threadId: THREAD_ID,
          result: prResult({ status: "created", number: 8, url: "https://ghe.internal/x/8" }),
          cwd: "/work/no-remote",
          commandId: Effect.succeed(CommandId.make("server:pr-created-link:counted-3")),
        }),
      ).toEqual({ thread: 1, project: 1, identity: 1 });

      const linked = (yield* orchestrator.getThreadShell(THREAD_ID))?.pullRequests ?? [];
      expect(linked.map((pr) => [pr.host, pr.repository, pr.number])).toEqual([
        ["github.com", "t3tools/t3code", 42],
        ["github.acme.test", "platform/tracked", 7],
        ["github.acme.test", "platform/api", 8],
      ]);
    }).pipe(Effect.provide(makeTestLayer())),
  );
});

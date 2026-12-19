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

  it("keeps non-default ports in createdPullRequestKey hosts", () => {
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

    expect(
      createdPullRequestKey(
        prResult({
          status: "created",
          number: 12,
          url: "https://azure.internal:8443/org/proj/_git/web/pullrequest/12",
        }),
        null,
      ),
    ).toEqual({
      host: "azure.internal:8443",
      repository: "org/proj/_git/web",
      number: 12,
      url: "https://azure.internal:8443/org/proj/_git/web/pullrequest/12",
    });

    expect(
      createdPullRequestKey(
        prResult({
          status: "created",
          number: 42,
          url: "https://github.com/t3tools/t3code/pull/42",
        }),
        null,
      ),
    ).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      number: 42,
      url: "https://github.com/t3tools/t3code/pull/42",
    });
  });

  it.effect("dispatches port-bearing hosts when linking created pull requests", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const dispatchedHosts: Array<{ readonly url: string; readonly host: string }> = [];
      const recordingOrchestrator: typeof orchestrator = {
        ...orchestrator,
        dispatch: (command) => {
          if (command.type === "thread.pull-request.link") {
            dispatchedHosts.push({ url: command.url, host: command.host });
          }
          return orchestrator.dispatch(command);
        },
      };

      yield* projects.create({
        commandId: CommandId.make("command:project:create:ports"),
        projectId: PROJECT_ID,
        title: "Project",
        workspaceRoot: "/workspace/project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:thread:create:ports"),
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const urls = [
        { number: 7, url: "http://forge.example:3000/acme/web/pulls/7" },
        { number: 12, url: "https://azure.internal:8443/org/proj/_git/web/pullrequest/12" },
        { number: 42, url: "https://github.com/t3tools/t3code/pull/42" },
      ] as const;
      for (const [index, entry] of urls.entries()) {
        yield* linkCreatedPullRequest({
          threadId: THREAD_ID,
          result: prResult({ status: "created", ...entry }),
          cwd: "/work/project",
          commandId: Effect.succeed(CommandId.make(`server:pr-created-link:port:${index}`)),
        }).pipe(Effect.provideService(Orchestrator.OrchestratorV2, recordingOrchestrator));
      }

      expect(dispatchedHosts).toEqual([
        { url: "http://forge.example:3000/acme/web/pulls/7", host: "forge.example:3000" },
        {
          url: "https://azure.internal:8443/org/proj/_git/web/pullrequest/12",
          host: "azure.internal:8443",
        },
        { url: "https://github.com/t3tools/t3code/pull/42", host: "github.com" },
      ]);
    }).pipe(Effect.provide(makeTestLayer())),
  );
});

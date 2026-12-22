import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  GitRefName,
  ProjectId,
  ProviderInstanceId,
  PullRequestOperationError,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestDiffResult,
  type PullRequestListInput,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
  type PullRequestSubmitReviewInput,
  type PullRequestSummary,
  type PullRequestThreadComment,
  type RuntimeMode,
  type ThreadPullRequestLink,
  type ThreadWorkspaceRevision,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpSchema, type Tool } from "effect/ai";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../../testkit/PullRequestFixtures.ts";
import { workspaceFixture, workspaceThreadFixture } from "../../../../testkit/workspaceFixtures.ts";
import * as NodePath from "@effect/platform-node/NodePath";
import * as GitManager from "../../../git/GitManager.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ServerConfig from "../../../config.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { emptyProjection } from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkspaceAccess from "../../../workspace/WorkspaceAccess.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as WorkspaceRepositoryResolver from "../../../workspace/WorkspaceRepositoryResolver.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "./handlers.ts";
import { CHILD_PULL_REQUEST_REPORT_NEXT, PullRequestsToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(pullRequests: ReadonlyArray<ThreadPullRequestLink>): PullRequestTestThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
    readonly baseBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, baseBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: baseBranch ?? "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly thread?: PullRequestTestThread;
  readonly workspace?: ThreadWorkspaceRevision;
  readonly project?: OrchestrationProjectShell;
  readonly checkoutProject?: OrchestrationProjectShell;
  readonly reject?: (command: OrchestrationCommand) => string | null;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  readonly git?: Partial<GitManager.GitManager["Service"]>;
  readonly managedPolicy?: Parameters<typeof ServerSettings.layerTest>[1];
}

const NO_GUIDE: PullRequestReviewGuideResult = { guide: null, run: null, currentHeadSha: "head-1" };

const layerBaseSupport = WorkspaceFolders.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-mcp-prs-",
      name: "mcp-pull-requests",
      environmentDescriptor: {
        environmentId: EnvironmentId.make("environment-1"),
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      },
    }),
  ),
);

const makeHarness = Effect.fn("makePullRequestsToolkitHarness")(function* (
  options: HarnessOptions = {},
) {
  const realProjects = yield* ProjectService.ProjectService;
  const realOrchestrator = yield* Orchestrator.OrchestratorV2;
  const realThreads = yield* ThreadManagement.ThreadManagementService;
  const realWorkspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const guideRequests = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const guideReadCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly reference: PullRequestRef;
      readonly options: { readonly includeHeadShaWithoutGuide?: boolean } | undefined;
    }>
  >([]);
  const thread = options.thread ?? makeThread([]);
  const project = options.project ?? makeProject();
  const workspaceThread = { ...workspaceThreadFixture(options.workspace), id: THREAD_ID };
  const threadShell = (): ReturnType<typeof v2PullRequestThread> => ({
    ...v2PullRequestThread(thread),
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
  });
  const gitOverrides = options.git ?? {};
  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const rejection = options.reject?.(command) ?? null;
      if (rejection !== null)
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: rejection,
        });
      yield* Ref.update(commands, (recorded) => [...recorded, command]);
      return { sequence: 1, storedEvents: [] };
    });
  const layerThreads = Layer.succeed(
    ThreadManagement.ThreadManagementService,
    ThreadManagement.ThreadManagementService.of({
      ...realThreads,
      getThreadShell: (id) =>
        Effect.succeed(
          id === thread.id
            ? {
                ...threadShell(),
                activeRunId: RunId.make("run:pr-test"),
                status: "running",
              }
            : McpToolAccessTestkit.liveThreadShell(id),
        ),
      getThreadRecords: () =>
        Effect.succeed(
          emptyProjection({
            type: "thread.created",
            id: EventId.make("created"),
            threadId: THREAD_ID,
            occurredAt: workspaceThread.createdAt,
            payload: workspaceThread,
          }),
        ),
      getShellSnapshot: () =>
        Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: [
            {
              ...threadShell(),
              activeRunId: RunId.make("run:pr-test"),
              status: "running",
            },
          ],
          archivedThreads: [],
        }),
    }),
  );
  const layerNoopFileSystem = Layer.succeed(
    FileSystem.FileSystem,
    FileSystem.makeNoop({ realPath: Effect.succeed }),
  );
  const layerRepositoryResolver = Layer.effect(
    WorkspaceRepositoryResolver.WorkspaceRepositoryResolver,
    Effect.map(WorkspaceRepositoryResolver.WorkspaceRepositoryResolver, (real) =>
      WorkspaceRepositoryResolver.WorkspaceRepositoryResolver.of({
        ...real,
        verify: () => Effect.void,
      }),
    ),
  ).pipe(
    Layer.provide(WorkspaceRepositoryResolver.layer),
    Layer.provide(GitVcsDriver.layer),
    Layer.provide(VcsProcess.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-pr-handlers-" })),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(layerNoopFileSystem),
    Layer.provide(NodePath.layer),
  );
  const layerWorkspaceAccess = WorkspaceAccess.layer.pipe(
    Layer.provide(layerThreads),
    Layer.provide(layerRepositoryResolver),
    Layer.provide(layerNoopFileSystem),
    Layer.provide(NodePath.layer),
  );
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        ...realProjects,
        getShell: () => Effect.succeedSome(project),
        listShells: () => Effect.succeed(options.projects ?? [project]),
      }),
    ),
    Layer.succeed(
      PullRequestReviewGuideService.PullRequestReviewGuideService,
      PullRequestReviewGuideService.PullRequestReviewGuideService.of({
        get: (input, options) =>
          Ref.update(guideReadCalls, (recorded) => [
            ...recorded,
            { reference: input, options },
          ]).pipe(Effect.as(NO_GUIDE)),
        generate: (input) =>
          Ref.update(guideRequests, (recorded) => [...recorded, input]).pipe(
            Effect.as({
              ...NO_GUIDE,
              run: {
                _tag: "Running" as const,
                headSha: "head-1",
                startedAt: "2026-10-11T00:00:00.000Z",
              },
              started: true,
            }),
          ),
      }),
    ),
    Layer.succeed(
      Orchestrator.OrchestratorV2,
      Orchestrator.OrchestratorV2.of({
        ...realOrchestrator,
        getThreadShell: (id) => Effect.succeed(id === thread.id ? threadShell() : null),
        dispatch,
      }),
    ),
    pullRequestServiceTestLayer({
      addressedProject: (_projectId, checkoutRoot) =>
        Effect.succeed(
          options.checkoutProject?.workspaceRoot === checkoutRoot
            ? (options.checkoutProject ?? project)
            : project,
        ),
      ...options.pullRequests,
    }),
    gitManagerTestLayer({
      pullRequestDetail: (input) =>
        gitOverrides.pullRequestDetail?.(input) ??
        options.pullRequests?.detail?.({ ...input.reference, allowStale: false }) ??
        Effect.die("pullRequests.detail is not mocked"),
      pullRequestRead: (input) =>
        gitOverrides.pullRequestRead?.(input) ??
        Effect.gen(function* () {
          const detail = (yield* (
            gitOverrides.pullRequestDetail?.({
              cwd: input.cwd,
              reference: input.reference,
            }) ??
            options.pullRequests?.detail?.({
              ...input.reference,
              allowStale: false,
            }) ??
            Effect.die("pullRequests.detail is not mocked")
          )) as PullRequestDetail;
          const activity = yield* (
            options.pullRequests?.activity?.(input.reference, "conversation") ??
            Effect.die("pullRequests.activity is not mocked")
          );
          const diff =
            input.diff === undefined
              ? Option.none()
              : Option.some(
                  yield* (
                    options.pullRequests?.diff?.({
                      ...input.reference,
                      ...(input.diff.cursor === undefined ? {} : { cursor: input.diff.cursor }),
                    }) ?? Effect.die("pullRequests.diff is not mocked")
                  ),
                );
          return { detail, activity, diff };
        }),
      ...gitOverrides,
    }),
    Layer.succeed(
      WorkspaceFolders.WorkspaceFolders,
      WorkspaceFolders.WorkspaceFolders.of({
        ...realWorkspaceFolders,
        forThread: () =>
          Effect.succeed({
            folders: (project.trackedFolders ?? []).map((folder) => ({
              name: folder.name,
              path: folder.path,
              isGitRepository: true,
            })),
            extraRoots: [],
          }),
      }),
    ),
    NodeServices.layer,
    ServerSettings.layerTest({}, options.managedPolicy),
    layerWorkspaceAccess,
    layerThreads,
  );
  const layerWithWatchService = PullRequestWatchService.layer.pipe(
    Layer.provideMerge(layerDependencies),
    Layer.provide(NodeCrypto.layer),
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerWithWatchService),
      ),
    ),
  );
  const call = <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["pull-requests"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provide(layerDependencies),
    );
  return { commands, guideRequests, guideReadCalls, call };
});

it.layer(layerBaseSupport)("pull requests toolkit", (it) => {
  describe("pull request toolkit handlers", () => {
    it.effect("refuses a credential without the pull-requests capability", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness
          .call("list_thread_pull_requests", {}, ["preview"])
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "McpCapabilityUnavailableError",
          capability: "pull-requests",
          threadId: THREAD_ID,
        });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("links by URL with source agent on the token's thread", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/T3Tools/T3Code/pull/123/files",
        });
        expect(result).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
          url: "https://github.com/T3Tools/T3Code/pull/123/files",
          alreadyLinked: false,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.link",
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 123,
            source: "agent",
          },
        ]);
      }),
    );

    it.effect("asks a subagent thread to end with its PR report after it links", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: {
            ...makeThread([]),
            lineage: {
              rootThreadId: ThreadId.make("parent"),
              parentThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            },
          },
        });
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/t3tools/t3code/pull/124",
        });
        expect(result).toMatchObject({ number: 124, next: CHILD_PULL_REQUEST_REPORT_NEXT });
      }),
    );

    it.effect.each([
      {
        url: "https://VCS.example.com/review/123456?view=files#comments",
        host: "vcs.example.com",
      },
      { url: "http://VCS.example.com:8080/review/123456", host: "vcs.example.com:8080" },
    ])(
      "preserves an unrecognised URL $url with an explicit repository and number",
      ({ url, host }) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({ project: makeProject(null) });
          const result = yield* harness.call("link_pull_request", {
            url,
            repository: "Team/Project",
            number: 123456,
            host: "ignored.example.com",
          });
          expect(result).toEqual({
            host,
            repository: "team/project",
            number: 123456,
            url,
            alreadyLinked: false,
          });
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            { type: "thread.pull-request.link", host, repository: "team/project", url },
          ]);
        }),
    );

    it.effect("keeps recognised URL fields authoritative over explicit target fields", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/T3Tools/T3Code/pull/123",
          host: "vcs.example.com",
          repository: "team/project",
          number: 456,
        });
        expect(result).toMatchObject({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
        });
      }),
    );

    it.effect("deduplicates and unlinks an unrecognised URL by its explicit key", () =>
      Effect.gen(function* () {
        const url = "https://vcs.example.com/review/123456";
        const harness = yield* makeHarness({
          thread: makeThread([
            makeLink(123456, { host: "vcs.example.com", repository: "team/project", url }),
          ]),
        });
        const input = { url, repository: "Team/Project", number: 123456 };
        expect(yield* harness.call("link_pull_request", input)).toMatchObject({
          alreadyLinked: true,
        });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        expect(yield* harness.call("unlink_pull_request", input)).toMatchObject({
          host: "vcs.example.com",
          repository: "team/project",
          number: 123456,
          wasLinked: true,
        });
      }),
    );

    it.effect.each([
      { url: "https://vcs.example.com/review/123456", repository: "team/project" },
      { url: "https://vcs.example.com/review/123456", number: 123456 },
      { url: "file:///review/123456", repository: "team/project", number: 123456 },
      { url: "https://github.com/team/project/issues/5", repository: "team/project", number: 5 },
      {
        url: "https://gitlab.acme.com/team/project/-/issues/5",
        repository: "team/project",
        number: 5,
      },
    ])("rejects an invalid or incomplete URL target %j", (input) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness.call("link_pull_request", input).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("rejects a non-PR URL on the project's own self-hosted forge", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "code.acme.com/team/project",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@code.acme.com:team/project.git",
            },
            provider: SourceControlProviderKind.make("gitlab"),
            displayName: "team/project",
          }),
        });
        const error = yield* harness
          .call("link_pull_request", {
            url: "https://code.acme.com/team/project/-/issues/5",
            repository: "team/project",
            number: 5,
          })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
      }),
    );

    it.effect("builds the URL in the project host's own shape", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "gitlab.com/group/sub/project",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@gitlab.com:group/sub/project.git",
            },
            provider: SourceControlProviderKind.make("gitlab"),
            displayName: "group/sub/project",
          }),
        });
        const result = yield* harness.call("link_pull_request", {
          repository: "group/sub/project",
          number: 42,
        });
        expect(result.url).toBe("https://gitlab.com/group/sub/project/-/merge_requests/42");
        expect(result.host).toBe("gitlab.com");
        const other = yield* harness.call("link_pull_request", {
          host: "gitlab.example.test",
          repository: "team/repo",
          number: 7,
        });
        expect(other.url).toBe("https://gitlab.example.test/team/repo/-/merge_requests/7");
        const onGitHub = yield* harness.call("link_pull_request", {
          host: "github.com",
          repository: "acme/web",
          number: 9,
        });
        expect(onGitHub.url).toBe("https://github.com/acme/web/pull/9");
      }),
    );

    it.effect("links a URL but not a bare number when the project's host is unknown", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "scm.example.test/team/repo",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "http://dummy:secret@scm.example.test:8080/Team/Repo",
            },
            provider: SourceControlProviderKind.make("unknown"),
            displayName: "team/repo",
          }),
        });
        const error = yield* harness
          .call("link_pull_request", { repository: "Team/Repo", number: 124 })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestUrlUnavailableError" });

        const supplied = "https://github.com/team/repo/pull/123";
        const fromUrl = yield* harness.call("link_pull_request", { url: supplied });
        expect(fromUrl).toEqual({
          host: "github.com",
          repository: "team/repo",
          number: 123,
          url: supplied,
          alreadyLinked: false,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", number: 123, url: supplied },
        ]);
      }),
    );

    it.effect("says when repository is not owner/repo on a known host", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ project: makeProject() });
        const error = yield* harness
          .call("link_pull_request", { repository: "github.com/org/repo", number: 1 })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestRepositoryInvalidError" });
        expect(error.message).toContain("owner/repo");
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("treats a duplicate link as alreadyLinked rather than an error", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(123)]),
          reject: (command) =>
            command.type === "thread.pull-request.link" ? "already linked" : null,
        });
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/t3tools/t3code/pull/123",
        });
        expect(result.alreadyLinked).toBe(true);
      }),
    );

    it.effect("unlinks a linked pull request and reports a missing one as wasLinked=false", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(5)]),
          reject: (command) =>
            command.type === "thread.pull-request.unlink" && command.number !== 5
              ? "not linked"
              : null,
        });
        const linked = yield* harness.call("unlink_pull_request", {
          repository: "t3tools/t3code",
          number: 5,
        });
        expect(linked).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 5,
          wasLinked: true,
        });
        const missing = yield* harness.call("unlink_pull_request", {
          url: "https://github.com/t3tools/t3code/pull/9",
        });
        expect(missing.wasLinked).toBe(false);
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.unlink", number: 5 },
        ]);
      }),
    );

    it.effect("links several pull requests in one call", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(1), { ...makeLink(2), source: "stack-dismissed" }]),
        });
        const url = (number: number) => `https://github.com/t3tools/t3code/pull/${number}`;
        const result = yield* harness.call("link_pull_requests", {
          urls: [url(1), url(2), url(3), url(3), "https://example.com/not-a-pr"],
        });
        expect(result).toEqual({
          linked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [2, 3] }],
          alreadyLinked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [1] }],
          linkedCount: 3,
          invalidUrls: ["https://example.com/not-a-pr"],
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", number: 2, source: "agent" },
          { type: "thread.pull-request.link", number: 3, source: "agent" },
        ]);
      }),
    );

    it.effect("unlinks every visible pull request in the given states in one call", () =>
      Effect.gen(function* () {
        const withState = (number: number, state: "open" | "closed" | "merged") => {
          const link = makeLink(number, { headBranch: `branch-${number}` });
          return { ...link, snapshot: { ...link.snapshot!, state } };
        };
        const harness = yield* makeHarness({
          thread: makeThread([
            withState(1, "merged"),
            withState(2, "open"),
            withState(3, "closed"),
            makeLink(4),
            { ...withState(5, "merged"), source: "stack-dismissed" },
          ]),
        });
        const result = yield* harness.call("unlink_pull_requests", {
          states: ["closed", "merged"],
        });
        expect(result).toEqual({
          unlinked: [
            { host: "github.com", repository: "t3tools/t3code", state: "merged", numbers: [1] },
            { host: "github.com", repository: "t3tools/t3code", state: "closed", numbers: [3] },
          ],
          unlinkedCount: 2,
          remaining: 2,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.unlink", number: 1 },
          { type: "thread.pull-request.unlink", number: 3 },
        ]);
      }),
    );

    it.effect("lists visible links with host state and derived chain order", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([
            makeLink(3, { headBranch: "feat-c", baseBranch: "feat-b", source: "agent" }),
            makeLink(1, { headBranch: "feat-a", baseBranch: "main", source: "created" }),
            makeLink(2, { headBranch: "feat-b", baseBranch: "feat-a", source: "agent" }),
            makeLink(9, { source: "stack-dismissed" }),
            makeLink(10),
          ]),
        });
        const result = yield* harness.call("list_thread_pull_requests", {});
        expect(result.pullRequests.map((entry) => entry.number)).toEqual([1, 2, 3, 10]);
        expect(result.pullRequests[2]).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 3,
          url: "https://github.com/t3tools/t3code/pull/3",
          source: "agent",
          watching: false,
          state: "open",
          title: "PR 3",
          headBranch: "feat-c",
          baseBranch: "feat-b",
          isDraft: false,
          stack: { kind: "derived", position: 3, size: 3 },
        });
        expect(result.pullRequests[3]).toMatchObject({
          number: 10,
          state: null,
          title: null,
          headBranch: null,
          stack: null,
        });
        expect(result.chains).toEqual([
          { kind: "derived", numbers: [1, 2, 3] },
          { kind: "derived", numbers: [10] },
        ]);
      }),
    );
  });

  describe("pull request guide tools", () => {
    it.effect(
      "writes guides through the project whose checkout is each pull request's repository",
      () =>
        Effect.gen(function* () {
          const other = {
            ...makeProject({
              canonicalKey: "github.com/acme/web",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/web.git",
              },
              provider: SourceControlProviderKind.make("github"),
              displayName: "acme/web",
              owner: "acme",
              name: "web",
            }),
            id: ProjectId.make("project-web"),
          };
          // A fork's canonical key follows its upstream; its own repository is `origin`.
          const fork = {
            ...makeProject({
              canonicalKey: "github.com/acme/web",
              locator: {
                source: "git-remote",
                remoteName: "upstream",
                remoteUrl: "https://github.com/acme/web.git",
              },
              origin: {
                canonicalKey: "github.com/someone/web",
                remoteUrl: "https://github.com/someone/web.git",
              },
              provider: SourceControlProviderKind.make("github"),
              displayName: "acme/web",
              owner: "acme",
              name: "web",
            }),
            id: ProjectId.make("project-fork"),
          };
          const harness = yield* makeHarness({ projects: [makeProject(), other, fork] });
          const result = yield* harness.call("write_pull_request_guides", {
            pullRequests: [
              { url: "https://github.com/acme/web/pull/7" },
              { repository: "t3tools/t3code", number: 12 },
              { url: "https://github.com/someone/else/pull/1" },
              { url: "https://github.com/someone/web/pull/3" },
            ],
          });
          expect(
            result.guides.map((guide) => [guide.repository, guide.number, guide.outcome]),
          ).toEqual([
            ["acme/web", 7, "started"],
            ["t3tools/t3code", 12, "started"],
            ["someone/else", 1, "failed"],
            ["someone/web", 3, "started"],
          ]);
          expect(result.guides[2]?.detail).toContain("No project in this environment");
          expect(
            (yield* Ref.get(harness.guideRequests)).map((ref) => [ref.projectId, ref.number]),
          ).toEqual([
            ["project-web", 7],
            [PROJECT_ID, 12],
            ["project-fork", 3],
          ]);
        }),
    );

    it.effect("reports an unreadable entry on its own and still writes the rest of the batch", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("write_pull_request_guides", {
          pullRequests: [
            { url: "https://example.com/not-a-pull-request" },
            { repository: "t3tools/t3code" },
            { repository: "t3tools/t3code", number: 5 },
          ],
        });
        expect(result.guides.map((guide) => guide.outcome)).toEqual([
          "failed",
          "failed",
          "started",
        ]);
        expect(result.guides[0]?.detail).toContain("not a recognised pull request URL");
        expect(result.guides[1]?.detail).toContain("Pass either url");
        expect((yield* Ref.get(harness.guideRequests)).map((ref) => ref.number)).toEqual([5]);
      }),
    );

    it.effect(
      "reads a guide on a host readable without a checkout through the caller's project",
      () =>
        Effect.gen(function* () {
          const api = makeProject({
            canonicalKey: "github.com/acme/api",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:acme/api.git",
            },
            provider: SourceControlProviderKind.make("github"),
            displayName: "acme/api",
            owner: "acme",
            name: "api",
          });
          const harness = yield* makeHarness({ project: api });
          const result = yield* harness.call("read_pull_request_guide", {
            url: "https://github.com/acme/web/pull/123",
          });
          expect(result).toMatchObject({
            host: "github.com",
            repository: "acme/web",
            number: 123,
            guide: null,
            currentHeadSha: "head-1",
          });
          expect(yield* Ref.get(harness.guideReadCalls)).toEqual([
            {
              reference: {
                projectId: PROJECT_ID,
                host: "github.com",
                repository: "acme/web",
                number: 123,
                target: {
                  provider: SourceControlProviderKind.make("github"),
                  origin: "https://github.com",
                },
              },
              options: { includeHeadShaWithoutGuide: true },
            },
          ]);
        }),
    );

    it.effect("resolves a named guide through the thread's pinned checkout", () =>
      Effect.gen(function* () {
        const workspaceRoot = "/workspace/previous";
        const harness = yield* makeHarness({
          thread: { ...makeThread([]), projectWorkspaceRoot: workspaceRoot },
          checkoutProject: {
            ...makeProject({
              canonicalKey: "gitlab.test/t3tools/t3code",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://gitlab.test/t3tools/t3code.git",
              },
              provider: SourceControlProviderKind.make("gitlab"),
            }),
            workspaceRoot,
          },
        });
        const result = yield* harness.call("read_pull_request_guide", {
          repository: "t3tools/t3code",
          number: 7,
        });
        expect(result.url).toBe("https://gitlab.test/t3tools/t3code/-/merge_requests/7");
      }),
    );
  });

  describe("source control tools", () => {
    const branchThread = {
      ...makeThread([]),
      worktreePath: "/workspace/worktree",
      branchPullRequest: {
        projectId: PROJECT_ID,
        repository: "t3tools/t3code",
        number: 42,
        url: "https://github.com/t3tools/t3code/pull/42",
      },
    };
    const makeSummary = (
      overrides: Partial<PullRequestSummary> & { readonly state: PullRequestSummary["state"] },
    ): PullRequestSummary => ({
      provider: SourceControlProviderKind.make("github"),
      projectId: PROJECT_ID,
      repository: "t3tools/t3code",
      number: 42,
      title: "Add tools",
      url: "https://github.com/t3tools/t3code/pull/42",
      headBranch: GitRefName.make("tools"),
      baseBranch: GitRefName.make("main"),
      updatedAt: "2026-08-02T00:00:00.000Z",
      ...overrides,
    });
    const detail: PullRequestDetail = {
      provider: SourceControlProviderKind.make("github"),
      capabilities: {
        diff: true,
        comment: true,
        actions: ["merge", "close", "reopen", "enable-auto-merge"],
        mergeMethods: ["merge", "squash", "rebase"],
        search: true,
        review: {
          inlineComment: true,
          rangeComment: true,
          reply: true,
          resolve: true,
          verdicts: ["comment", "approve", "request-changes"],
        },
        reviewers: { request: true, listCandidates: true },
      },
      viewerPermissions: {
        actions: ["merge", "close", "reopen", "enable-auto-merge"],
        comment: true,
        resolve: true,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: true,
      },
      projectId: PROJECT_ID,
      projectTitle: "Project",
      workspaceRoot: "/workspace/project",
      repository: "t3tools/t3code",
      number: 42,
      title: "Add tools",
      body: "Adds tools.",
      url: "https://github.com/t3tools/t3code/pull/42",
      state: "open",
      isDraft: false,
      visibility: "private",
      author: null,
      headBranch: GitRefName.make("tools"),
      baseBranch: GitRefName.make("main"),
      headSha: "abc123",
      mergeability: "mergeable",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:00.000Z",
      mergedAt: null,
      closedAt: null,
      labels: [],
      reviewers: [],
      mergeCapabilities: { merge: true, squash: true, rebase: true },
      checks: [
        { name: "CI", status: "success", description: null, url: null },
        { name: "Lint", status: "failure", description: null, url: null },
        { name: "E2E", status: "cancelled", description: null, url: null },
        { name: "Deploy", status: "pending", description: null, url: null },
        {
          name: "Approval",
          status: "action-required",
          description: null,
          url: null,
          placeholder: true,
        },
        { name: "Docs", status: "skipped", description: null, url: null },
      ],
    };
    const reviewThread = (id: string, isResolved: boolean) => ({
      id,
      path: "a.ts",
      line: 1,
      side: "right" as const,
      isResolved,
      isOutdated: false,
      comments: [],
    });
    const activity: PullRequestActivity = {
      comments: [],
      commentCount: 0,
      commentsTruncated: false,
      reviewThreads: [reviewThread("open-thread", false), reviewThread("done-thread", true)],
      commits: [],
    };

    it.effect("reads the thread's branch PR compactly, adding only the sections asked", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const edited = {
          id: "edited",
          author: null,
          body: "Review completed",
          createdAt: "2026-11-01T00:00:00Z",
          editedAt: "2026-11-01T00:03:00Z",
          url: null,
        };
        let reviewThreadsTruncated = false;
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () =>
              Effect.sync(() => ({
                ...activity,
                comments: [
                  { ...edited, kind: "issue-comment" as const, path: null, reviewState: null },
                ],
                commentCount: 1,
                reviewThreads: activity.reviewThreads.map((thread) => ({
                  ...thread,
                  comments: [edited],
                })),
                reviewThreadsTruncated,
              })),
          },
        });
        const compact = yield* harness.call("pull_request_read", {});
        expect(compact).toMatchObject({
          visibility: "private",
          headSha: "abc123",
          checks: { passed: 2, pending: 1, failed: ["Lint", "E2E"], incomplete: true },
          unresolvedThreads: 1,
        });
        expect(compact.body).toBeUndefined();
        expect(compact.checkRuns).toBeUndefined();
        expect(compact.conversation).toBeUndefined();
        expect(compact.unresolvedThreadsTruncated).toBeUndefined();
        const result = yield* harness.call("pull_request_read", { include: ["body", "threads"] });
        expect(asked[1]).toEqual({
          projectId: PROJECT_ID,
          host: "github.com",
          repository: "t3tools/t3code",
          number: 42,
          target: { provider: "github", origin: "https://github.com" },
          allowStale: false,
        });
        expect(result.body).toBe("Adds tools.");
        expect(result.checkRuns).toBeUndefined();
        expect(result.conversation?.comments).toBeUndefined();
        expect(result.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual([
          "open-thread",
        ]);
        // Unfetched threads may be unresolved, so the compact count says it is partial.
        reviewThreadsTruncated = true;
        expect(yield* harness.call("pull_request_read", {})).toMatchObject({
          unresolvedThreads: 1,
          unresolvedThreadsTruncated: true,
        });
        const commentsOnly = yield* harness.call("pull_request_read", { include: ["comments"] });
        expect(commentsOnly.conversation?.truncated).toBe(false);
        const timestamps = { createdAt: edited.createdAt, editedAt: edited.editedAt };
        expect(commentsOnly.conversation?.comments?.[0]).toMatchObject(timestamps);
        expect(result.conversation?.reviewThreads?.[0]?.comments[0]).toMatchObject(timestamps);
        const threadsOnly = yield* harness.call("pull_request_read", { include: ["threads"] });
        expect(threadsOnly.conversation?.truncated).toBe(true);
      }),
    );

    it.effect("pages a long conversation and the PR list through the cursors they return", () =>
      Effect.gen(function* () {
        const comment = (body: string): PullRequestThreadComment => ({
          id: body.slice(0, 8),
          author: null,
          body,
          createdAt: "2026-11-01T00:00:00Z",
          url: null,
        });
        const long = (id: string) => ({
          ...reviewThread(id, false),
          comments: [comment("x".repeat(20_000))],
        });
        const listed: Array<PullRequestListInput> = [];
        let firstResolved = false;
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () =>
              Effect.sync(() => ({
                ...activity,
                reviewThreads: [
                  {
                    ...long("first"),
                    isResolved: firstResolved,
                    nextCommentsCursor: "later",
                  },
                  long("second"),
                  reviewThread("done-thread", true),
                ],
              })),
            threadComments: (input) =>
              Effect.succeed(
                input.cursor === "later"
                  ? { comments: [comment("reply")], nextCursor: null }
                  : { comments: [], nextCursor: null },
              ),
            list: (input) =>
              Effect.sync(() => listed.push(input)).pipe(
                Effect.as({
                  viewers: {},
                  providers: [],
                  entries: [],
                  errors: [],
                  truncated: input.cursors === undefined,
                  nextCursors: input.cursors === undefined ? { "t3tools/t3code": "page-2" } : {},
                }),
              ),
          },
        });
        const first = yield* harness.call("pull_request_read", { include: ["threads"] });
        expect(first.conversation?.reviewThreads).toMatchObject([
          { id: "first", moreComments: false, comments: [{}, { body: "reply" }] },
        ]);
        const cursor = first.conversation?.nextCursor;
        expect(cursor).toEqual(expect.any(String));
        // The agent resolves what it read; the next page still starts at the next thread.
        firstResolved = true;
        const second = yield* harness.call("pull_request_read", { cursor: cursor! });
        expect(second.conversation?.comments).toBeUndefined();
        expect(second.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual(["second"]);
        expect(second.conversation?.nextCursor).toBeNull();
        // A cursor past the current end finishes instead of repeating an empty page.
        const stale = Base64Url.encode(
          JSON.stringify({ threads: 99, comments: null, includeResolved: false }),
        );
        const past = yield* harness.call("pull_request_read", { cursor: stale });
        expect(past.conversation).toMatchObject({ reviewThreads: [], nextCursor: null });

        const page = yield* harness.call("pull_request_list", {});
        yield* harness.call("pull_request_list", { cursor: page.nextCursor! });
        expect(listed.map((input) => input.cursors)).toEqual([
          undefined,
          { "t3tools/t3code": "page-2" },
        ]);
        const invalid = yield* harness
          .call("pull_request_read", { cursor: "not-a-cursor" })
          .pipe(Effect.flip);
        expect(invalid._tag).toBe("PullRequestCursorInvalidError");
      }),
    );

    it.effect("asks for a number when the thread's branch has no PR", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestBranchHasNoneError");
      }),
    );

    it.effect("uses the listed fork for numbered PRs and keeps the branch's upstream PR", () =>
      Effect.gen(function* () {
        const project = makeProject();
        const updated: Array<PullRequestRef> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          project: {
            ...project,
            repositoryIdentity: {
              ...project.repositoryIdentity!,
              origin: {
                canonicalKey: "github.com/contributor/t3code",
                remoteUrl: "git@github.com:contributor/t3code.git",
              },
            },
          },
          pullRequests: {
            update: (input) => Effect.sync(() => void updated.push(input)),
          },
        });
        yield* harness.call("pull_request_update", { number: 42, title: "Fork PR" });
        yield* harness.call("pull_request_update", { title: "Branch PR" });
        yield* harness.call("pull_request_update", {
          number: 42,
          repository: "t3tools/t3code",
          title: "Explicit upstream PR",
        });
        expect(updated).toMatchObject([
          { host: "github.com", repository: "contributor/t3code", number: 42 },
          { host: "github.com", repository: "t3tools/t3code", number: 42 },
          { host: "github.com", repository: "t3tools/t3code", number: 42 },
        ]);
      }),
    );

    it.effect(
      "lists and targets PRs from the thread's pinned checkout after the project moves",
      () =>
        Effect.gen(function* () {
          const project = makeProject();
          const listed: Array<string | undefined> = [];
          const updated: PullRequestService.CheckoutRef[] = [];
          const workspaceRoot = "/workspace/previous";
          const harness = yield* makeHarness({
            thread: { ...branchThread, projectWorkspaceRoot: workspaceRoot },
            project,
            checkoutProject: {
              ...project,
              workspaceRoot,
              repositoryIdentity: {
                ...project.repositoryIdentity!,
                origin: { canonicalKey: "github.com/contributor/previous" },
              },
            },
            pullRequests: {
              list: (_input, checkout) =>
                Effect.sync(() => void listed.push(checkout)).pipe(
                  Effect.as({
                    entries: [],
                    errors: [],
                    truncated: false,
                    nextCursors: {},
                  } as never),
                ),
              update: (input) => Effect.sync(() => void updated.push(input)),
            },
          });
          yield* harness.call("pull_request_list", {});
          yield* harness.call("pull_request_update", { number: 42, title: "Previous checkout" });
          expect({ listed, updated }).toMatchObject({
            listed: [workspaceRoot],
            updated: [{ host: "github.com", repository: "contributor/previous", number: 42 }],
          });
          expect(updated[0]?.[PullRequestService.checkoutRoot]).toBe(workspaceRoot);
        }),
    );

    it.effect("reads the PR this thread opened before status sync reports it", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const opened = (headBranch: string) =>
          makeHarness({
            thread: { ...makeThread([makeLink(43, { source: "created" })]), branch: "tools" },
            pullRequests: {
              summary: () =>
                Effect.succeed(
                  makeSummary({ state: "open", headBranch: GitRefName.make(headBranch) }),
                ),
              detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
              activity: () => Effect.succeed(activity),
            },
          });
        const harness = yield* opened("tools");
        yield* harness.call("pull_request_read", {});
        expect(asked).toMatchObject([{ number: 43 }]);

        // Before sync, the host says which branch it came from; another branch's is not this one.
        const moved = yield* opened("old");
        const unsynced = yield* moved.call("pull_request_read", {}).pipe(Effect.flip);
        expect(unsynced._tag).toBe("PullRequestBranchHasNoneError");

        // After a switch to another branch, the PR opened from the old one is not the branch's.
        const switched = yield* makeHarness({
          thread: {
            ...makeThread([makeLink(43, { source: "created", headBranch: "old" })]),
            branch: "new",
          },
        });
        const error = yield* switched
          .call("pull_request_update", { title: "New title" })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestBranchHasNoneError");
      }),
    );

    it.effect(
      "defaults to the primary repository's PR when a newer secondary PR uses the same branch",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            thread: {
              ...makeThread([
                makeLink(43, { source: "created", headBranch: "tools" }),
                makeLink(44, {
                  source: "created",
                  headBranch: "tools",
                  repository: "acme/backend",
                  url: "https://github.com/acme/backend/pull/44",
                }),
              ]),
              branch: "tools",
            },
            workspace: workspaceFixture({ projectId: PROJECT_ID }),
            pullRequests: {
              update: (ref) =>
                Effect.sync(() => {
                  expect(ref).toMatchObject({ repository: "t3tools/t3code", number: 43 });
                }),
            },
          });
          yield* harness.call("pull_request_update", { title: "Primary PR" });
        }),
    );

    it.effect("merges pinned to the head the agent checked", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            runAction: (input) => Effect.sync(() => void actions.push(input)),
            summary: () => Effect.succeed(makeSummary({ state: "open" })),
          },
        });
        const result = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "abc123",
          method: "squash",
          auto: true,
        });
        expect(result).toMatchObject({ number: 42, state: "open" });
        expect(actions).toMatchObject([
          {
            number: 42,
            action: "enable-auto-merge",
            expectedHeadSha: "abc123",
            mergeMethod: "squash",
          },
        ]);
      }),
    );

    it.effect("a stack merge pins every open layer up to the PR", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        let lowerHead: string | undefined = "bbb";
        let targetHead = "stale";
        const layer = (number: number, state: "open" | "merged", headSha: string | undefined) => ({
          number,
          state,
          ...(headSha === undefined ? {} : { headSha }),
          headBranch: `layer-${number}`,
        });
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            stack: (_input, options) =>
              options?.bypassCache !== true
                ? Effect.die("a merge must not pin heads from the cache")
                : Effect.succeed({
                    id: "stack-1",
                    number: 7,
                    url: "https://github.com/acme/app/stacks/7",
                    base: "main",
                    layers: [
                      layer(40, "merged", "aaa"),
                      layer(41, "open", lowerHead),
                      layer(42, "open", targetHead),
                      layer(43, "open", "ddd"),
                    ],
                  }),
            runAction: (input) => Effect.sync(() => void actions.push(input)),
            summary: () => Effect.succeed(makeSummary({ state: "merged" })),
          },
        });
        yield* harness.call("pull_request_merge", { expectedHeadSha: "ccc", stack: true });
        expect(actions).toMatchObject([
          {
            number: 42,
            action: "merge",
            stackNumber: 7,
            expectedStackHeads: [
              { number: 41, headSha: "bbb" },
              { number: 42, headSha: "ccc" },
            ],
          },
        ]);
        const fullHead = "c0ffee1234567890abcdef1234567890abcdef12";
        targetHead = fullHead;
        yield* harness.call("pull_request_merge", { expectedHeadSha: "c0ffee1", stack: true });
        expect(actions[1]?.expectedStackHeads).toEqual([
          { number: 41, headSha: "bbb" },
          { number: 42, headSha: fullHead },
        ]);
        lowerHead = undefined;
        const unpinned = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "ccc", stack: true })
          .pipe(Effect.flip);
        expect(unpinned._tag).toBe("PullRequestForgeError");
        expect(actions).toHaveLength(2);
      }),
    );

    it.effect("re-running checks reopens a watch that saw its checks finish", () =>
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: "abc123",
          failedChecks: ["test"],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const rerun = (checksPending: boolean | undefined, reran: boolean) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              thread: {
                ...branchThread,
                pullRequests: [
                  makeLink(42, {
                    watch: checksPending === undefined ? watch : { ...watch, checksPending },
                  }),
                ],
              },
              pullRequests: {
                rerunChecks: () => Effect.succeed([{ name: "test", rerun: reran, detail: null }]),
              },
            });
            yield* harness.call("ci_rerun", {});
            return yield* Ref.get(harness.commands);
          });
        expect(yield* rerun(false, true)).toMatchObject([
          { type: "thread.pull-request-watch.checks-reopen", threadId: THREAD_ID },
        ]);
        // Nothing re-ran, or the watch has no answer to clear.
        expect(yield* rerun(false, false)).toEqual([]);
        expect(yield* rerun(undefined, true)).toEqual([]);
      }),
    );

    it.effect.each([
      { worktreePath: "/workspace/worktree", expectedCwd: "/workspace/worktree" },
      { worktreePath: null, expectedCwd: "/workspace/original-checkout" },
    ])(
      "opens a PR from the thread's checkout and links it even if dismissed: $expectedCwd",
      ({ worktreePath, expectedCwd }) =>
        Effect.gen(function* () {
          const opened: Array<{
            readonly cwd: string;
            readonly draft: boolean | undefined;
            readonly private: boolean | undefined;
          }> = [];
          const harness = yield* makeHarness({
            thread: {
              ...makeThread([makeLink(43, { source: "stack-dismissed" })]),
              projectWorkspaceRoot: "/workspace/original-checkout",
              worktreePath,
            },
            git: {
              createPullRequest: (input) =>
                Effect.sync(() =>
                  opened.push({ cwd: input.cwd, draft: input.draft, private: input.private }),
                ).pipe(
                  Effect.as({
                    status: "created" as const,
                    url: "https://github.com/t3tools/t3code/pull/43",
                    number: 43,
                    baseBranch: "main",
                    headBranch: "tools",
                    title: input.title,
                  }),
                ),
            },
          });
          const result = yield* harness.call("pull_request_create", {
            title: "Add tools",
            body: "Adds tools.",
            draft: true,
            private: true,
          });
          expect(result).toMatchObject({ number: 43, created: true });
          expect(opened).toEqual([{ cwd: expectedCwd, draft: true, private: true }]);
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            { type: "thread.pull-request.link", number: 43, source: "created" },
          ]);
        }),
    );

    it.effect("opens a PR from the one repository inside a project folder that is not one", () =>
      Effect.gen(function* () {
        const opened: Array<string> = [];
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            trackedFolders: [{ path: "/workspace/project/site", name: "site", discovered: true }],
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => opened.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
        expect(opened).toEqual(["/workspace/project/site"]);
      }),
    );

    it.effect("creates and links a PR from the named workspace repository", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          workspace: workspaceFixture({ projectId: PROJECT_ID }),
          thread: {
            ...makeThread([]),
            worktreePath: "/tasks/frontend",
            branch: "feature/frontend",
          },
          git: {
            createPullRequest: ({ cwd }) =>
              Effect.sync(() => {
                expect(cwd).toBe("/tasks/backend");
                return {
                  status: "created" as const,
                  url: "https://github.com/acme/backend/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "feature/backend",
                  title: "Add tools",
                };
              }),
          },
        });
        const input = { repositoryAlias: "backend", title: "Add tools", body: "Adds tools." };
        yield* harness.call("pull_request_create", { ...input, repositoryAlias: "missing" }).pipe(
          Effect.flip,
          Effect.map((error) => expect(error.message).toContain("workspace repository")),
        );
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        expect(yield* harness.call("pull_request_create", input)).toMatchObject({
          repository: "acme/backend",
          number: 43,
          created: true,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", threadId: THREAD_ID, repository: "acme/backend" },
        ]);
      }),
    );

    it.effect("refuses a read-only workspace repository before opening a PR", () =>
      Effect.gen(function* () {
        const workspace = workspaceFixture({ projectId: PROJECT_ID });
        const harness = yield* makeHarness({
          workspace: {
            ...workspace,
            bindings: workspace.bindings.map((binding) =>
              binding.alias === "backend" ? { ...binding, accessIntent: "read_only" } : binding,
            ),
          },
        });
        const error = yield* harness
          .call("pull_request_create", { repositoryAlias: "backend", title: "Add tools", body: "" })
          .pipe(Effect.flip);
        expect(error.message).toContain("read-only");
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect(
      "lists the selected repository when the forge has yet to return a created PR's URL",
      () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            workspace: workspaceFixture({ projectId: PROJECT_ID }),
            git: {
              createPullRequest: ({ title }) =>
                Effect.succeed({
                  status: "created",
                  headBranch: "tools",
                  baseBranch: "main",
                  title,
                }),
            },
            pullRequests: {
              list: (_input, checkout) =>
                Effect.sync(() => {
                  expect(checkout).toBe("/tasks/backend");
                  return { entries: [], errors: [], truncated: false, nextCursors: {} } as never;
                }),
            },
          });
          const input = { repositoryAlias: "backend", title: "Add tools", body: "" };
          const error = yield* harness.call("pull_request_create", input).pipe(Effect.flip);
          expect(error.message).toContain('pull_request_list with repositoryAlias "backend"');
          yield* harness.call("pull_request_list", input);
        }),
    );

    it.effect("links the PR it opened and says when its labels were not added", () =>
      Effect.gen(function* () {
        const opened: Array<string> = [];
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            trackedFolders: [{ path: "/workspace/project/site", name: "site", discovered: true }],
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => opened.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
        expect(opened).toEqual(["/workspace/project/site"]);
      }),
    );

    it.effect("opens a PR from a project folder that is a repository without a remote", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-root-" });
        yield* fs.makeDirectory(`${root}/.git`);
        const opened: Array<string> = [];
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            workspaceRoot: root,
            trackedFolders: [{ path: `${root}/site`, name: "site", discovered: true }],
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => opened.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
        expect(opened).toEqual([root]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("names the repositories when a project folder that is not one holds several", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            trackedFolders: [
              { path: "/workspace/project/site", name: "site", discovered: true },
              { path: "/workspace/project/api", name: "api", discovered: true },
            ],
          },
          git: { createPullRequest: () => Effect.die("must not push") },
        });
        const error = yield* Effect.flip(
          harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." }),
        );
        expect(error.message).toContain("(site, api)");
      }),
    );

    describe("pull_request_create and the repository's push hooks", () => {
      const opened = (title: string) => ({
        status: "created" as const,
        url: "https://github.com/t3tools/t3code/pull/43",
        number: 43,
        baseBranch: "main",
        headBranch: "tools",
        title,
      });
      type PushHooks = Parameters<
        GitManager.GitManager["Service"]["createPullRequest"]
      >[0]["pushHooks"];
      const unapproved = (digest: string) =>
        new GitManager.GitPushHooksUnapprovedError({
          branch: "tools",
          files: ["/workspace/worktree/.husky/pre-push"],
          commands: [],
          digest,
        });
      /** A checkout whose push would run one hook holding `digest()`; records each attempt. */
      const hooked = (digest: () => string) => {
        const attempts: Array<PushHooks> = [];
        const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
          Effect.suspend(() => {
            attempts.push(input.pushHooks);
            const hooks = input.pushHooks;
            return hooks === undefined || hooks === "off" || hooks.approvedDigest === digest()
              ? Effect.succeed(opened(input.title))
              : Effect.fail(unapproved(digest()));
          });
        return { attempts, createPullRequest };
      };
      const lowerThread = (runtimeMode: RuntimeMode = "auto-accept-edits") => ({
        ...makeThread([]),
        runtimeMode,
        worktreePath: "/workspace/worktree",
      });
      const args = { title: "Add tools", body: "Adds tools." };
      /** A sessionless client: it is asked by the call's answer and calls again with the reply. */
      const asClient = (
        elicitation: boolean,
        reply?: { readonly action: string; readonly state: string },
      ) => {
        const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
        const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(McpClientInput.McpClientInput, { request }),
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of({
                clientId: 1,
                protocolVersion: "2026-07-28",
                clientCapabilities: new McpSchema.ClientCapabilities(
                  elicitation ? { elicitation: {} } : {},
                ),
                ...(reply === undefined
                  ? {}
                  : {
                      inputResponses: { "push-hooks": { action: reply.action } },
                      requestState: reply.state,
                    }),
              }),
            ),
          );
        return { request, provide };
      };

      it.effect("a Full access thread pushes as it always has", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({
            thread: { ...lowerThread("full-access") },
            git,
          });
          const client = asClient(true);
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(git.attempts).toEqual([undefined]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect("names the bound repository in the push hooks approval", () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            thread: lowerThread(),
            workspace: workspaceFixture({ projectId: PROJECT_ID }),
            git: hooked(() => "digest-1"),
          });
          const client = asClient(true);
          yield* harness
            .call("pull_request_create", { ...args, repositoryAlias: "backend" })
            .pipe(client.provide, Effect.flip);
          expect(Ref.getUnsafe(client.request)?.inputRequests?.["push-hooks"]).toMatchObject({
            params: { message: expect.stringContaining('in "backend"') },
          });
        }),
      );

      it.effect.each([
        ["a Supervised thread", { thread: lowerThread("approval-required") }],
        [
          "a Full access thread above the administrator's limit",
          {
            thread: lowerThread("full-access"),
            managedPolicy: {
              organization: "Example Corp",
              lockedSettings: [],
              limits: { maxRuntimeMode: "auto" },
            },
          },
        ],
      ] as const)("%s runs no hook before a person is asked", ([, options]) =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ ...options, git });
          const client = asClient(true);
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          // The only attempt approved no hook, so it pushed nothing.
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          const asked = Ref.getUnsafe(client.request);
          expect(asked?.requestState).toBe("digest-1 1");
          expect(asked?.inputRequests).toEqual({
            "push-hooks": {
              method: "elicitation/create",
              params: {
                mode: "form",
                message:
                  "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          });
        }),
      );

      it.effect("pushes with the hooks a person approved", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "accept", state: "digest-1 1" });
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(result).not.toHaveProperty("note");
          expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect("pushes nothing when the person declines", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "decline", state: "digest-1 1" });
          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(client.provide, Effect.flip);
          expect(error).toMatchObject({
            _tag: "PullRequestForgeError",
            message:
              "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
          });
          expect(git.attempts).toEqual([]);
          expect(yield* Ref.get(harness.commands)).toEqual([]);
        }),
      );

      it.effect("asks again when the hooks are not the ones the person approved", () =>
        Effect.gen(function* () {
          // Edited after the question went out: the approval was for other contents.
          const git = hooked(() => "digest-2");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "accept", state: "digest-1 1" });
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
          const asked = Ref.getUnsafe(client.request);
          expect(asked?.requestState).toBe("digest-2 2");
          expect(JSON.stringify(asked?.inputRequests)).toContain("(contents digest-2)");
        }),
      );

      /** A client with a session; `onAsk` runs when the server elicits approval. */
      const sessionClient = (onAsk: (message: string) => Effect.Effect<void>) => ({
        provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of({
                clientId: 1,
                protocolVersion: "2025-06-18",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              }),
            ),
            Effect.provideService(
              McpSchema.McpServerClient,
              McpSchema.McpServerClient.of({
                clientId: 1,
                protocolVersion: "2025-06-18",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
                clientInfo: { name: "pull-requests-test", version: "1" },
                initializePayload: {
                  protocolVersion: "2025-06-18",
                  capabilities: { elicitation: {} },
                  clientInfo: { name: "pull-requests-test", version: "1" },
                },
                getClient: Effect.succeed({
                  listRoots: () => Effect.die("unused"),
                  createMessage: () => Effect.die("unused"),
                  elicit: (request) =>
                    onAsk(request.message).pipe(
                      Effect.as({ action: "accept" as const, content: {} }),
                    ),
                }),
              }),
            ),
          ),
      });

      it.effect("pushes without a prompt when the push would run no hook", () =>
        Effect.gen(function* () {
          const attempts: Array<PushHooks> = [];
          const harness = yield* makeHarness({
            thread: lowerThread(),
            git: {
              createPullRequest: (input) =>
                Effect.sync(() => {
                  attempts.push(input.pushHooks);
                  return opened(input.title);
                }),
            },
          });
          const client = asClient(true);
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(result).not.toHaveProperty("note");
          // Still not an unrestricted push: a hook that appears later needs the approval too.
          expect(attempts).toEqual([{ approvedDigest: null }]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect(
        "pushes with hooks off for a client that did not declare elicitation, and says so",
        () =>
          Effect.gen(function* () {
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const result = yield* asClient(false).provide(
              harness.call("pull_request_create", args),
            );
            expect(result).toMatchObject({
              number: 43,
              created: true,
              note: "The repository's push hooks were not run, because this client cannot ask a person to approve them.",
            });
            expect(git.attempts).toEqual([{ approvedDigest: null }, "off"]);
          }),
      );

      describe("in a thread whose adapter shows the request to the person", () => {
        const UNCONFIRMED =
          "T3 Code has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.";
        const QUESTION =
          "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?";
        /** The thread's requests, kept for an adapter that passes on what the person answered. */
        const shown = Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
          const provide =
            (client: ReturnType<typeof asClient>) =>
            <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(
                Effect.provideService(McpClientInput.McpClientInput, {
                  request: client.request,
                  sessions,
                }),
                client.provide,
              );
          return { sessions, provide };
        });
        /** One call that ends asking; returns the state its request went out with. */
        const ask = (
          harness: Effect.Success<ReturnType<typeof makeHarness>>,
          provide: Effect.Success<typeof shown>["provide"],
        ) =>
          Effect.gen(function* () {
            const client = asClient(true);
            yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
            return Ref.getUnsafe(client.request)!.requestState!;
          });

        it.effect("a reply that accepts pushes nothing when the person approved nothing", () =>
          Effect.gen(function* () {
            const { provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);

            const error = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
            expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
            // The attempt that asked, and none after the reply.
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            expect(yield* Ref.get(harness.commands)).toEqual([]);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("pushes once the person approved the request in the app", () =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, QUESTION, true);

            const result = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })));
            expect(result).toMatchObject({ number: 43, created: true });
            expect(git.attempts).toEqual([
              { approvedDigest: null },
              { approvedDigest: "digest-1" },
            ]);
            // One approval is one push: the same reply sent again is not one.
            const again = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
            expect(again).toMatchObject({ message: UNCONFIRMED });
            expect(git.attempts).toHaveLength(2);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("over a session, a reply that accepts pushes nothing without the person", () =>
          Effect.gen(function* () {
            const { sessions } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const error = yield* harness.call("pull_request_create", args).pipe(
              Effect.provideService(McpClientInput.McpClientInput, {
                request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
                sessions,
              }),
              sessionClient(() => Effect.void).provide,
              Effect.flip,
            );
            expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            expect(yield* sessions.findApprovalRequest(THREAD_ID, QUESTION)).toBeUndefined();
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("over a session, pushes once the person approved the request in the app", () =>
          Effect.gen(function* () {
            const { sessions } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const result = yield* harness.call("pull_request_create", args).pipe(
              Effect.provideService(McpClientInput.McpClientInput, {
                request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
                sessions,
              }),
              sessionClient((message) => sessions.answerApprovalRequests(THREAD_ID, message, true))
                .provide,
            );
            expect(result).toMatchObject({ number: 43, created: true });
            expect(git.attempts).toEqual([
              { approvedDigest: null },
              { approvedDigest: "digest-1" },
            ]);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );
      });

      it.effect("asks a client with a session over that session and waits for the answer", () =>
        Effect.gen(function* () {
          const asked: Array<string> = [];
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const result = yield* harness
            .call("pull_request_create", args)
            .pipe(sessionClient((message) => Effect.sync(() => void asked.push(message))).provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(asked).toEqual([
            "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
          ]);
          expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
        }),
      );
    });

    it.effect("replies to and resolves a review thread, and refuses resolving without one", () =>
      Effect.gen(function* () {
        const calls: Array<string> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            replyToThread: (input) => Effect.sync(() => calls.push(`reply ${input.threadId}`)),
            setThreadResolution: (input) =>
              input.threadId === "locked-thread"
                ? Effect.fail(
                    new PullRequestOperationError({
                      operation: "setThreadResolution",
                      detail: "Locked.",
                    }),
                  )
                : Effect.sync(() => void calls.push(`resolve ${input.threadId} ${input.resolved}`)),
          },
        });
        const result = yield* harness.call("pull_request_respond", {
          reviewThreadId: "open-thread",
          body: "Fixed.",
          resolved: true,
        });
        expect(result).toMatchObject({ replied: true, resolved: true });
        expect(calls).toEqual(["reply open-thread", "resolve open-thread true"]);
        const partial = yield* harness
          .call("pull_request_respond", {
            reviewThreadId: "locked-thread",
            body: "Fixed.",
            resolved: true,
          })
          .pipe(Effect.flip);
        expect(partial.message).toContain("The reply was posted");
        const error = yield* harness
          .call("pull_request_respond", { body: "Done", resolved: true })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestNothingToDoError");
      }),
    );

    it.effect("places review comments by the diff page that shows their line", () =>
      Effect.gen(function* () {
        const reviews: Array<PullRequestSubmitReviewInput> = [];
        const pages: Record<string, PullRequestDiffResult> = {
          first: {
            patch:
              "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n",
            truncated: false,
            nextCursor: "second",
          },
          second: {
            patch:
              "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -9,1 +9,2 @@\n kept\n+added\n" +
              "diff --git a/old.ts b/renamed.ts\n--- a/old.ts\n+++ b/renamed.ts\n@@ -1,2 +1,2 @@\n kept\n-before\n+after\n",
            truncated: false,
            nextCursor: null,
          },
        };
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            diff: (input) => Effect.succeed(pages[input.cursor ?? "first"]!),
            submitReview: (input) => Effect.sync(() => void reviews.push(input)),
          },
        });
        yield* harness.call("pull_request_review", {
          verdict: "request-changes",
          body: "Two things.",
          comments: [
            { path: "b.ts", line: 10, startLine: 9, body: "Why?" },
            { path: "a.ts", line: 1, side: "old", body: "Keep this." },
            { path: "renamed.ts", line: 2, startLine: 1, body: "Check rename." },
          ],
        });
        expect(reviews).toMatchObject([
          {
            number: 42,
            verdict: "request-changes",
            body: "Two things.",
            comments: [
              {
                path: "b.ts",
                position: { kind: "added", newLine: 10 },
                startPosition: { kind: "context", oldLine: 9, newLine: 9, side: "right" },
              },
              { path: "a.ts", position: { kind: "deleted", oldLine: 1 } },
              {
                path: "renamed.ts",
                oldPath: "old.ts",
                position: { kind: "added", newLine: 2 },
                startPosition: { kind: "context", oldLine: 1, newLine: 1, side: "right" },
              },
            ],
          },
        ]);
        expect(reviews[0]!.comments[0]).not.toHaveProperty("oldPath");
        expect(reviews[0]!.comments[1]).not.toHaveProperty("oldPath");

        // A line the diff never shows fails before anything is posted.
        const error = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "a.ts", line: 40, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(error.message).toContain("a.ts line 40 (new side) is not in this PR's diff");
        expect(reviews).toHaveLength(1);

        // A range whose start the diff shows names its end, the line that is missing.
        const rangeError = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "b.ts", line: 40, startLine: 9, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(rangeError.message).toContain("b.ts line 40 (new side) is not in this PR's diff");

        // A range whose end the diff shows still names its start.
        const startError = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "b.ts", line: 10, startLine: 2, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(startError.message).toContain("b.ts line 2 (new side) is not in this PR's diff");
        expect(reviews).toHaveLength(1);
      }),
    );

    it.effect("pins a review to the head the caller read, and approves only with one", () =>
      Effect.gen(function* () {
        const reviews: Array<PullRequestSubmitReviewInput> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            submitReview: (input) => Effect.sync(() => void reviews.push(input)),
          },
        });
        yield* harness.call("pull_request_review", {
          verdict: "approve",
          expectedHeadSha: "abc1234def5678",
        });
        expect(reviews).toMatchObject([{ verdict: "approve", expectedHeadSha: "abc1234def5678" }]);

        const error = yield* harness
          .call("pull_request_review", { verdict: "approve" })
          .pipe(Effect.flip);
        expect(error.message).toContain("expectedHeadSha");
        expect(reviews).toHaveLength(1);

        yield* harness.call("pull_request_review", { verdict: "comment", body: "A question." });
        expect(reviews).toHaveLength(2);
        expect(reviews[1]).not.toHaveProperty("expectedHeadSha");
      }),
    );

    it.effect("updates labels, requests reviewers by login, and closes the PR", () =>
      Effect.gen(function* () {
        const calls: Array<unknown> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            setLabels: (input) =>
              Effect.sync(() => void calls.push(["labels", input.labels, input.applied])),
            reviewerCandidates: (input) =>
              Effect.succeed({
                candidates: [
                  {
                    id: "MDQ6VXNlcjE=",
                    kind: "user",
                    login: input.query === "Octo" ? "octo" : "x",
                    name: null,
                    avatarUrl: null,
                    isRequested: false,
                  },
                  {
                    id: "core",
                    kind: "team",
                    login: "acme/core",
                    name: null,
                    avatarUrl: null,
                    isRequested: false,
                  },
                ],
                truncated: false,
              }),
            requestReviewers: (input) =>
              Effect.sync(() => void calls.push(["reviewers", input.reviewers])),
            runAction: (input) => Effect.sync(() => void calls.push(["action", input.action])),
          },
        });
        yield* harness.call("pull_request_update", {
          addLabels: ["bug"],
          removeLabels: ["wip"],
          requestReviewers: ["Octo", "acme/core"],
          state: "closed",
        });
        expect(calls).toEqual([
          ["labels", ["bug"], true],
          ["labels", ["wip"], false],
          [
            "reviewers",
            [
              { id: "MDQ6VXNlcjE=", kind: "user" },
              { id: "core", kind: "team" },
            ],
          ],
          ["action", "close"],
        ]);
        const unknown = yield* harness
          .call("pull_request_update", { requestReviewers: ["nobody"] })
          .pipe(Effect.flip);
        expect(unknown.message).toContain("No reviewer named nobody");
      }),
    );

    it.effect("assigns repository default reviewers via pull_request_update", () =>
      Effect.gen(function* () {
        const assignedRefs: Array<number> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            assignDefaultReviewers: (ref) =>
              Effect.sync(() => {
                assignedRefs.push(ref.number);
                return { assigned: ["bob", "carol"] };
              }),
          },
        });
        const result = yield* harness.call("pull_request_update", {
          assignDefaultReviewers: true,
        });
        expect(assignedRefs).toEqual([42]);
        expect(result.assignedDefaultReviewers).toEqual(["bob", "carol"]);
      }),
    );
  });
});

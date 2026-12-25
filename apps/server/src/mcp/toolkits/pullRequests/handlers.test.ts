import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  GitRefName,
  ProjectId,
  RunId,
  ThreadId,
} from "@t2code/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t2code/contracts/orchestrationProject";
import type { OrchestrationV2ServerCommand as OrchestrationCommand } from "@t2code/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { RuntimeMode } from "@t2code/contracts/providerPolicy";
import {
  PullRequestOperationError,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestDiffResult,
  type PullRequestListInput,
  type PullRequestRef,
  type PullRequestSubmitReviewInput,
  type PullRequestSummary,
  type PullRequestThreadComment,
} from "@t2code/contracts/pullRequest";
import type { PullRequestReviewGuideResult } from "@t2code/contracts/pullRequestReviewGuide";
import { SourceControlProviderKind } from "@t2code/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t2code/contracts/threadPullRequest";
import { describe, expect, it } from "@effect/vitest";
import * as McpProviderSessions from "@t2code/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import type * as Tool from "effect/ai/Tool";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../../testkit/PullRequestFixtures.ts";
import * as GitManager from "../../../git/GitManager.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as PullRequestSyncReactor from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestReviewGuideService from "../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "./handlers.ts";
import { PullRequestsToolkit } from "./tools.ts";
import { listThreadPullRequests } from "./handlers.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  inThread = true,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: inThread
    ? {
        threadId: THREAD_ID,
        providerSessionId: "provider-session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      }
    : undefined,
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/ashutoshpw/t2code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:ashutoshpw/t2code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "Ashutoshpw/T2Code",
    owner: "Ashutoshpw",
    name: "T2Code",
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

/** A project whose repository identity comes from its `origin` remote. */
function remoteProject(
  canonicalKey: string,
  remoteUrl: string,
  provider: string,
  overrides: Partial<NonNullable<OrchestrationProjectShell["repositoryIdentity"]>> = {},
): OrchestrationProjectShell {
  return makeProject({
    canonicalKey,
    locator: { source: "git-remote", remoteName: "origin", remoteUrl },
    provider: SourceControlProviderKind.make(provider),
    displayName: canonicalKey.slice(canonicalKey.indexOf("/") + 1),
    ...overrides,
  });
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
    repository: "ashutoshpw/t2code",
    number,
    url: `https://github.com/ashutoshpw/t2code/pull/${number}`,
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

/** The result a test's checkout returns for a push that opens PR 43 from `tools`. */
const createdPr = (title: string): GitManager.GitCreatePullRequestResult => ({
  status: "created",
  url: "https://github.com/ashutoshpw/t2code/pull/43",
  number: 43,
  baseBranch: "main",
  headBranch: "tools",
  title,
});

interface HarnessOptions {
  readonly thread?: PullRequestTestThread;
  readonly project?: OrchestrationProjectShell;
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
      prefix: "t2-mcp-prs-",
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
  const syncRequests = yield* Ref.make<ReadonlyArray<number>>([]);
  const thread = options.thread ?? makeThread([]);
  const project = options.project ?? makeProject();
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
  const watch = PullRequestWatchService.PullRequestWatchService;
  const guides = PullRequestReviewGuideService.PullRequestReviewGuideService;
  const orchestrator = Orchestrator.OrchestratorV2;
  const folders = WorkspaceFolders.WorkspaceFolders;
  const threads = ThreadManagement.ThreadManagementService;
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(watch, watch.of({ setWatching: () => Effect.die("unused") })),
    Layer.succeed(
      PullRequestSyncReactor.PullRequestSyncReactor,
      PullRequestSyncReactor.PullRequestSyncReactor.of({
        start: () => Effect.die("unused"),
        drain: Effect.void,
        requestSync: (key) => Ref.update(syncRequests, (recorded) => [...recorded, key.number]),
      }),
    ),
    Layer.succeed(
      PullRequestWatchService.PullRequestWatchService,
      PullRequestWatchService.PullRequestWatchService.of({
        setWatching: () => Effect.die("unused"),
      }),
    ),
    Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        ...realProjects,
        getShell: () => Effect.succeedSome(project),
        listShells: () => Effect.succeed(options.projects ?? [project]),
      }),
    ),
    Layer.succeed(
      guides,
      guides.of({
        get: () => Effect.succeed(NO_GUIDE),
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
      orchestrator,
      orchestrator.of({
        ...realOrchestrator,
        getThreadShell: (id) =>
          Effect.succeed(id === thread.id ? v2PullRequestThread(thread) : null),
        dispatch,
      }),
    ),
    pullRequestServiceTestLayer({
      addressedProject: () => Effect.succeed(project),
      ...options.pullRequests,
    }),
    gitManagerTestLayer({
      pullRequestDetail: ({ reference }) =>
        options.pullRequests?.detail?.({ ...reference, allowStale: false }) ??
        Effect.die("pullRequests.detail is not mocked"),
      pullRequestRead: ({ reference, diff }) =>
        Effect.gen(function* () {
          const detail = yield* (
            options.pullRequests?.detail?.({
              ...reference,
              allowStale: false,
            }) ?? Effect.die("pullRequests.detail is not mocked")
          );
          const activity = yield* (
            options.pullRequests?.activity?.(reference, "conversation") ??
            Effect.die("pullRequests.activity is not mocked")
          );
          const diffResult =
            diff === undefined
              ? Option.none()
              : Option.some(
                  yield* (
                    options.pullRequests?.diff?.({
                      ...reference,
                      ...(diff.cursor === undefined ? {} : { cursor: diff.cursor }),
                    }) ?? Effect.die("pullRequests.diff is not mocked")
                  ),
                );
          return { detail, activity, diff: diffResult };
        }),
      ...options.git,
    }),
    Layer.succeed(
      folders,
      folders.of({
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
    Layer.succeed(
      threads,
      threads.of({
        ...realThreads,
        getThreadShell: (id) =>
          Effect.succeed(
            id === thread.id
              ? {
                  ...v2PullRequestThread(thread),
                  activeRunId: RunId.make("run:pr-test"),
                  status: "running",
                }
              : McpToolAccessTestkit.liveThreadShell(id),
          ),
      }),
    ),
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["pull-requests"],
    inThread = true,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        invocation(capabilities, inThread),
      ),
      Effect.provide(layerDependencies),
    );
  return { commands, guideRequests, syncRequests, call };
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

    it.effect("asks a thread-less client for threadId only where the tool takes one", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const direct = yield* harness
          .call("pull_request_read", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(direct.message).toBe(
          "This tool requires a T2 thread: this MCP client is not running inside one.",
        );
        const threaded = yield* harness
          .call("list_thread_pull_requests", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(threaded.message).toBe(
          "Pass threadId: this MCP client is not running inside a T2 thread.",
        );
      }),
    );

    it.effect("points a bare thread uuid at the mcp: thread it belongs to", () =>
      Effect.gen(function* () {
        const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
        const harness = yield* makeHarness({
          thread: { ...makeThread([]), id: ThreadId.make(`mcp:${bareId}`) },
        });
        const error = yield* harness
          .call("link_pull_request", { threadId: bareId, number: 123 })
          .pipe(Effect.flip);
        expect(error.message).toBe(
          `Thread ${bareId} was not found. Did you mean \`mcp:${bareId}\`? Thread ids belong to one environment: for a thread on a linked one, find it with \`t2_environment_links\` and pass its \`environmentId\` to a tool that takes one.`,
        );
        expect(error).toMatchObject({ _tag: "OrchestratorMcpFailure", code: "thread_not_found" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("links by URL with source agent on the token's thread", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/Ashutoshpw/T2Code/pull/123/files",
        });
        expect(result).toEqual({
          host: "github.com",
          repository: "ashutoshpw/t2code",
          number: 123,
          url: "https://github.com/Ashutoshpw/T2Code/pull/123/files",
          alreadyLinked: false,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.link",
            threadId: THREAD_ID,
            host: "github.com",
            repository: "ashutoshpw/t2code",
            number: 123,
            source: "agent",
          },
        ]);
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
          url: "https://github.com/Ashutoshpw/T2Code/pull/123",
          host: "vcs.example.com",
          repository: "team/project",
          number: 456,
        });
        expect(result).toMatchObject({
          host: "github.com",
          repository: "ashutoshpw/t2code",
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
          project: remoteProject(
            "code.acme.com/team/project",
            "git@code.acme.com:team/project.git",
            "gitlab",
          ),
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
          project: remoteProject(
            "gitlab.com/group/sub/project",
            "git@gitlab.com:group/sub/project.git",
            "gitlab",
          ),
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

    it.effect("treats a duplicate link as alreadyLinked and refreshes its state", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(123)]),
          reject: (command) =>
            command.type === "thread.pull-request.link" ? "already linked" : null,
        });
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/ashutoshpw/t2code/pull/123",
        });
        expect(result.alreadyLinked).toBe(true);
        // regression: #58810 a settled thread's link kept the state it had at settle time
        expect(yield* Ref.get(harness.syncRequests)).toEqual([123]);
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
          repository: "ashutoshpw/t2code",
          number: 5,
        });
        expect(linked).toEqual({
          host: "github.com",
          repository: "ashutoshpw/t2code",
          number: 5,
          wasLinked: true,
        });
        const missing = yield* harness.call("unlink_pull_request", {
          url: "https://github.com/ashutoshpw/t2code/pull/9",
        });
        expect(missing.wasLinked).toBe(false);
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.unlink", number: 5 },
        ]);
      }),
    );

    it.effect("reports a dismissed stack member as not linked and leaves it dismissed", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(9, { source: "stack-dismissed" })]),
        });
        const result = yield* harness.call("unlink_pull_request", {
          repository: "ashutoshpw/t2code",
          number: 9,
        });
        expect(result.wasLinked).toBe(false);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("unlinks a PR named by number alone in the project's repository", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ thread: makeThread([makeLink(5)]) });
        expect(yield* harness.call("unlink_pull_request", { number: 5 })).toEqual({
          host: "github.com",
          repository: "ashutoshpw/t2code",
          number: 5,
          wasLinked: true,
        });
        expect(
          yield* harness
            .call("unlink_pull_request", { host: "gitlab.com", number: 5 })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PullRequestTargetIncompleteError" });
      }),
    );

    it.effect("links several pull requests in one call", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(1), { ...makeLink(2), source: "stack-dismissed" }]),
        });
        const url = (number: number) => `https://github.com/ashutoshpw/t2code/pull/${number}`;
        const result = yield* harness.call("link_pull_requests", {
          urls: [url(1), url(2), url(3), url(3), "https://example.com/not-a-pr"],
        });
        expect(result).toEqual({
          linked: [{ host: "github.com", repository: "ashutoshpw/t2code", numbers: [2, 3] }],
          alreadyLinked: [{ host: "github.com", repository: "ashutoshpw/t2code", numbers: [1] }],
          linkedCount: 3,
          invalidUrls: ["https://example.com/not-a-pr"],
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", number: 2, source: "agent" },
          { type: "thread.pull-request.link", number: 3, source: "agent" },
        ]);
        expect(yield* Ref.get(harness.syncRequests)).toEqual([1]);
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
            { host: "github.com", repository: "ashutoshpw/t2code", state: "merged", numbers: [1] },
            { host: "github.com", repository: "ashutoshpw/t2code", state: "closed", numbers: [3] },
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

    it("reports an older Forgejo link's HTTP port when listing thread links", () => {
      const result = listThreadPullRequests(
        makeThread([
          makeLink(42, {
            host: "forge.example",
            url: "http://forge.example:3000/ashutoshpw/t2code/pulls/42",
          }),
        ]),
      );
      expect(result.pullRequests[0]?.host).toBe("forge.example:3000");
    });

    describe("listThreadPullRequests", () => {
      it("reports a native stack position for each member", () => {
        const stack = {
          kind: "native" as const,
          id: "stack-1",
          number: 1,
          url: "https://github.com/ashutoshpw/t2code/stack/1",
          base: "main",
          layers: [
            { number: 1, headBranch: "a", state: "open" as const },
            { number: 2, headBranch: "b", state: "open" as const },
          ],
        };
        const result = listThreadPullRequests({
          pullRequests: [
            makeLink(2, { stack, source: "stack" }),
            makeLink(1, { stack, source: "created" }),
          ],
        });
        expect(result.pullRequests.map((entry) => [entry.number, entry.stack])).toEqual([
          [1, { kind: "native", position: 1, size: 2 }],
          [2, { kind: "native", position: 2, size: 2 }],
        ]);
        expect(result.chains).toEqual([{ kind: "native", numbers: [1, 2] }]);
      });
    });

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
          repository: "ashutoshpw/t2code",
          number: 3,
          url: "https://github.com/ashutoshpw/t2code/pull/3",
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

    it.effect("treats a duplicate link as alreadyLinked rather than an error", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(123)]),
          reject: (command) =>
            command.type === "thread.pull-request.link" ? "already linked" : null,
        });
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/ashutoshpw/t2code/pull/123",
        });
        expect(result.alreadyLinked).toBe(true);
      }),
    );
  });

  describe("pull request guide tools", () => {
    it.effect(
      "writes guides through the project whose checkout is each pull request's repository",
      () =>
        Effect.gen(function* () {
          const other = {
            ...remoteProject("github.com/acme/web", "git@github.com:acme/web.git", "github"),
            id: ProjectId.make("project-web"),
          };
          // A fork's canonical key follows its upstream; its own repository is `origin`.
          const fork = {
            ...remoteProject("github.com/acme/web", "https://github.com/acme/web.git", "github", {
              locator: {
                source: "git-remote",
                remoteName: "upstream",
                remoteUrl: "https://github.com/acme/web.git",
              },
              origin: {
                canonicalKey: "github.com/someone/web",
                remoteUrl: "https://github.com/someone/web.git",
              },
            }),
            id: ProjectId.make("project-fork"),
          };
          const harness = yield* makeHarness({ projects: [makeProject(), other, fork] });
          const result = yield* harness.call("write_pull_request_guides", {
            pullRequests: [
              { url: "https://github.com/acme/web/pull/7" },
              { repository: "ashutoshpw/t2code", number: 12 },
              { url: "https://github.com/someone/else/pull/1" },
              { url: "https://github.com/someone/web/pull/3" },
            ],
          });
          expect(
            result.guides.map((guide) => [guide.repository, guide.number, guide.outcome]),
          ).toEqual([
            ["acme/web", 7, "started"],
            ["ashutoshpw/t2code", 12, "started"],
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
            { repository: "ashutoshpw/t2code" },
            { repository: "ashutoshpw/t2code", number: 5 },
          ],
        });
        expect(result.guides.map((guide) => guide.outcome)).toEqual([
          "failed",
          "failed",
          "started",
        ]);
        expect(result.guides[0]?.detail).toContain("not a recognised pull request URL");
        expect(result.guides[1]?.detail).toContain("Pass url, or number and repository");
        expect((yield* Ref.get(harness.guideRequests)).map((ref) => ref.number)).toEqual([5]);
      }),
    );

    it.effect(
      "reads a guide on a host readable without a checkout through the caller's project",
      () =>
        Effect.gen(function* () {
          const api = remoteProject(
            "bitbucket.org/acme/api",
            "git@bitbucket.org:acme/api.git",
            "bitbucket",
          );
          const harness = yield* makeHarness({ project: api });
          const result = yield* harness.call("read_pull_request_guide", {
            url: "https://bitbucket.org/acme/web/pull-requests/123",
          });
          expect(result).toMatchObject({
            host: "bitbucket.org",
            repository: "acme/web",
            number: 123,
            guide: null,
            currentHeadSha: "head-1",
          });
        }),
    );

    it.effect("finds an Azure DevOps checkout for a pull request named by its full path", () =>
      Effect.gen(function* () {
        const azure = {
          ...remoteProject(
            "dev.azure.com/org/project/_git/web",
            "https://dev.azure.com/org/project/_git/web",
            "azure-devops",
          ),
          id: ProjectId.make("project-azure"),
        };
        const harness = yield* makeHarness({ projects: [makeProject(), azure] });
        const result = yield* harness.call("write_pull_request_guides", {
          pullRequests: [{ host: "dev.azure.com", repository: "org/project/_git/web", number: 9 }],
        });
        expect(result.guides.map((guide) => guide.outcome)).toEqual(["started"]);
        expect((yield* Ref.get(harness.guideRequests)).map((ref) => ref.projectId)).toEqual([
          "project-azure",
        ]);
      }),
    );
  });

  describe("source control tools", () => {
    const branchThread = {
      ...makeThread([]),
      worktreePath: "/workspace/worktree",
      branchPullRequest: {
        projectId: PROJECT_ID,
        repository: "ashutoshpw/t2code",
        number: 42,
        url: "https://github.com/ashutoshpw/t2code/pull/42",
      },
    };
    const makeSummary = (
      overrides: Partial<PullRequestSummary> & { readonly state: PullRequestSummary["state"] },
    ): PullRequestSummary => ({
      provider: SourceControlProviderKind.make("github"),
      projectId: PROJECT_ID,
      repository: "ashutoshpw/t2code",
      number: 42,
      title: "Add tools",
      url: "https://github.com/ashutoshpw/t2code/pull/42",
      headBranch: GitRefName.make("tools"),
      baseBranch: GitRefName.make("main"),
      updatedAt: "2026-08-02T00:00:00.000Z",
      ...overrides,
    });
    const detail: PullRequestDetail = {
      ...makeSummary({ state: "open" }),
      capabilities: {
        artifacts: true,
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
      projectTitle: "Project",
      workspaceRoot: "/workspace/project",
      body: "Adds tools.",
      isDraft: false,
      visibility: "private",
      author: null,
      headSha: "abc123",
      mergeability: "mergeable",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      createdAt: "2026-08-01T00:00:00.000Z",
      mergedAt: null,
      closedAt: null,
      labels: [],
      reviewers: [],
      mergeCapabilities: { merge: true, squash: true, rebase: true },
      checks: [
        { name: "CI", status: "success", description: null, url: null },
        { name: "Lint", status: "failure", description: "2 errors", url: null },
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
        { name: "Preview", status: "neutral", description: null, url: null },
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
        const meta = { type: "generic", commitSha: detail.headSha!, updatedAt: detail.updatedAt };
        const reports = [7, 8].map((number) => ({ ...meta, number, name: "Coverage" }));
        const body = "All lines covered";
        const preview = { author: null, markdown: body, body, truncated: false };
        const pages: number[] = [];
        const collapsed = `Over budget.<!-- run:1 -->\n<details><summary><img alt="Failed"> 2 checks</summary>${"row\n".repeat(200)}</details>`;
        const bot = { login: "reporter", name: null, avatarUrl: null, isBot: true };
        let reviewThreadsTruncated = false;
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            artifacts: ({ page, headSha }) => {
              expect(headSha).toBe(detail.headSha);
              pages.push(page);
              const rows = page === 1 ? [{ ...meta, number: 1, name: "Build" }] : reports;
              return Effect.succeed({
                items: rows.map((row) => ({ ...row, ...preview })),
                hasNextPage: page === 1,
              });
            },
            activity: () =>
              Effect.sync(() => ({
                ...activity,
                comments: [
                  { ...edited, kind: "issue-comment" as const, path: null, reviewState: null },
                  {
                    ...edited,
                    id: "reset",
                    kind: "review" as const,
                    path: null,
                    reviewState: "APPROVED",
                    approvalConfirmed: false,
                  },
                  ...[
                    { id: "status", author: bot, kind: "issue-comment" as const },
                    { id: "finding", author: bot, kind: "review" as const },
                    { id: "human", author: null, kind: "issue-comment" as const },
                  ].map((comment) => ({
                    ...edited,
                    ...comment,
                    body: collapsed,
                    path: null,
                    reviewState: null,
                  })),
                ],
                commentCount: 5,
                currentApprovers: [{ login: "julius", name: null, avatarUrl: null }],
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
          checks: {
            passed: 1,
            skipped: 1,
            neutral: 1,
            pending: 1,
            failed: ["Lint", "E2E"],
            incomplete: true,
          },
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
          repository: "ashutoshpw/t2code",
          number: 42,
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
        expect(commentsOnly.conversation?.currentApprovers).toEqual(["julius"]);
        const timestamps = { createdAt: edited.createdAt, editedAt: edited.editedAt };
        expect(commentsOnly.conversation?.comments?.[0]).toMatchObject(timestamps);
        expect(
          commentsOnly.conversation?.comments?.find((comment) => comment.id === "reset"),
        ).toMatchObject({ reviewState: "APPROVED", approvalConfirmed: false });
        expect(result.conversation?.reviewThreads?.[0]?.comments[0]).toMatchObject(timestamps);
        // Only a bot's status report is shortened; its reviews and people's comments are not.
        const [status, ...whole] = commentsOnly.conversation!.comments!.slice(2);
        expect(status!.body).toBe(
          "Over budget.\n[Failed 2 checks: 865 characters left out, read with fullTextCursor]",
        );
        expect(whole).toMatchObject([{ body: collapsed }, { body: collapsed }]);
        const full = yield* harness.call("pull_request_read", { cursor: status!.fullTextCursor! });
        expect(full.conversation?.comments).toMatchObject([{ id: "status", body: collapsed }]);
        const open = yield* harness.call("pull_request_read", { include: ["checks"] });
        expect(open.checkRuns?.map((check) => check.name)).toEqual([
          "Lint",
          "E2E",
          "Deploy",
          "Approval",
        ]);
        const all = yield* harness.call("pull_request_read", {
          cursor: open.passedAndSkippedRunsCursor!,
        });
        expect(all.checkRuns).toHaveLength(detail.checks.length);
        expect(all.checkRuns?.slice(0, 2)).toEqual([
          { name: "CI", status: "success", url: null },
          { name: "Lint", status: "failure", description: "2 errors", url: null },
        ]);
        const threadsOnly = yield* harness.call("pull_request_read", { include: ["threads"] });
        expect(threadsOnly.conversation?.truncated).toBe(true);
        expect(pages).toEqual([]);
        const first = yield* harness.call("pull_request_read", { include: ["artifacts"] });
        const last = yield* harness.call("pull_request_read", {
          cursor: first.artifacts!.nextCursor!,
        });
        expect(last.artifacts).toEqual({ items: reports, nextCursor: null });
        const search = yield* harness.call("pull_request_read", { artifact: "Coverage" });
        const match = yield* harness.call("pull_request_read", {
          cursor: search.artifacts!.nextCursor!,
        });
        expect(match.artifacts?.items).toEqual([{ ...reports[0], body }]);
        expect(pages).toEqual([1, 2, 1, 2]);
      }),
    );

    it.effect("reads an Azure DevOps PR by number at its organization and project", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const harness = yield* makeHarness({
          project: remoteProject(
            "dev.azure.com/contoso/project/_git/repo",
            "https://contoso@dev.azure.com/contoso/project/_git/repo",
            "azure-devops",
          ),
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        const result = yield* harness.call("pull_request_read", { number: 123 });
        expect(result).toMatchObject({
          host: "dev.azure.com",
          repository: "contoso/project/_git/repo",
          number: 123,
          url: "https://dev.azure.com/contoso/project/_git/repo/pullrequest/123",
        });
        expect(asked).toMatchObject([
          { host: "dev.azure.com", repository: "contoso/project/_git/repo", number: 123 },
        ]);
      }),
    );

    it.effect("reads a linked PR by number, keeping a recognised project host", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const linked = makeLink(55282, { source: "agent", linkedAt: "2026-12-13T00:00:00Z" });
        const dismissed = {
          ...linked,
          repository: "other/repo",
          url: "https://github.com/other/repo/pull/55282",
          source: "stack-dismissed" as const,
          linkedAt: "2026-12-12T00:00:00Z",
        };
        const harness = yield* makeHarness({
          project: { ...makeProject(), repositoryIdentity: null },
          thread: makeThread([dismissed, linked]),
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        const byRepoAndNumber = yield* harness.call("pull_request_read", {
          repository: "ashutoshpw/t2code",
          number: 55282,
        });
        expect(byRepoAndNumber).toMatchObject({
          host: "github.com",
          repository: "ashutoshpw/t2code",
          number: 55282,
          url: linked.url,
        });
        const byNumberOnly = yield* harness.call("pull_request_read", { number: 55282 });
        expect(byNumberOnly).toMatchObject({
          host: "github.com",
          repository: "ashutoshpw/t2code",
          number: 55282,
        });
        expect(asked).toMatchObject([
          { host: "github.com", repository: "ashutoshpw/t2code", number: 55282 },
          { host: "github.com", repository: "ashutoshpw/t2code", number: 55282 },
        ]);

        // A recognised project host wins over a link to the same repository and number elsewhere.
        const projectAsked: Array<PullRequestRef> = [];
        const onGitHub = yield* makeHarness({
          thread: makeThread([
            {
              ...linked,
              host: "gitlab.com",
              repository: "ashutoshpw/t2code",
              url: "https://gitlab.com/ashutoshpw/t2code/-/merge_requests/55282",
            },
          ]),
          pullRequests: {
            detail: (ref) => Effect.sync(() => projectAsked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        yield* onGitHub.call("pull_request_read", { number: 55282 });
        expect(projectAsked).toMatchObject([
          { host: "github.com", repository: "ashutoshpw/t2code", number: 55282 },
        ]);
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
                  nextCursors: input.cursors === undefined ? { "ashutoshpw/t2code": "page-2" } : {},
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
          { "ashutoshpw/t2code": "page-2" },
        ]);
        const invalid = yield* harness
          .call("pull_request_read", { cursor: "not-a-cursor" })
          .pipe(Effect.flip);
        expect(invalid._tag).toBe("PullRequestCursorInvalidError");
      }),
    );

    it.effect("does not pass off unsearched PRs as matches on a host without text search", () =>
      Effect.gen(function* () {
        const listWith = Effect.fn(function* (searchesOnHost: boolean) {
          const harness = yield* makeHarness({
            thread: branchThread,
            pullRequests: {
              list: () =>
                Effect.succeed({
                  viewers: {},
                  providers: [
                    {
                      host: "dev.azure.com",
                      kind: SourceControlProviderKind.make("azure-devops"),
                      searchesOnHost,
                      actions: [],
                      projectCount: 1,
                      configured: true,
                      detail: null,
                    },
                  ],
                  entries: [
                    {
                      provider: SourceControlProviderKind.make("azure-devops"),
                      host: "dev.azure.com",
                      projectId: branchThread.projectId,
                      projectTitle: "Project",
                      repository: "org/project/repo",
                      number: 7,
                      title: "Unrelated change",
                      url: "https://dev.azure.com/org/project/_git/repo/pullrequest/7",
                      author: null,
                      headBranch: "unrelated",
                      baseBranch: "main",
                      state: "open",
                      isDraft: false,
                      mergeability: "unknown",
                      additions: 0,
                      deletions: 0,
                      createdAt: "2026-11-01T00:00:00Z",
                      updatedAt: "2026-11-01T00:00:00Z",
                      viewerReviewRequested: false,
                      labels: [],
                    },
                  ],
                  errors: [],
                  truncated: true,
                  nextCursors: {},
                }),
            },
          });
          return yield* harness.call("pull_request_list", { query: "TICKET-4711", limit: 1 });
        });
        // Dropping the row or saying the host did not search both satisfy this.
        expect(yield* listWith(false)).not.toEqual(yield* listWith(true));
      }),
    );

    it.effect("reads the branch PR's guide when the call names none", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ thread: branchThread });
        expect(yield* harness.call("read_pull_request_guide", {})).toMatchObject({
          repository: "ashutoshpw/t2code",
          number: 42,
        });

        const none = yield* makeHarness();
        expect(yield* none.call("read_pull_request_guide", {}).pipe(Effect.flip)).toMatchObject({
          _tag: "PullRequestBranchHasNoneError",
        });

        // Unlinking and starting a run must not guess, and a client outside a thread has no branch.
        const unlink = yield* harness.call("unlink_pull_request", {}).pipe(Effect.flip);
        const outside = yield* harness
          .call("read_pull_request_guide", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(outside.message).toBe(unlink.message);
        const { guides } = yield* harness.call("write_pull_request_guides", { pullRequests: [{}] });
        expect(guides).toMatchObject([{ outcome: "failed", detail: unlink.message }]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        expect(yield* Ref.get(harness.guideRequests)).toEqual([]);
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
            runAction: (input) =>
              Effect.sync(() => {
                actions.push(input);
                return input.replyWithSummary ? makeSummary({ state: "merged" }) : undefined;
              }),
            summary: () => Effect.die("the merge was already confirmed"),
          },
        });
        const result = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "ccc",
          stack: true,
        });
        expect(result).toMatchObject({ number: 42, state: "merged" });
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

    it.effect("opens a PR from the thread's worktree and links it even if dismissed", () =>
      Effect.gen(function* () {
        const opened: Array<{
          readonly cwd: string;
          readonly draft: boolean | undefined;
          readonly private: boolean | undefined;
        }> = [];
        const harness = yield* makeHarness({
          thread: {
            ...makeThread([makeLink(43, { source: "stack-dismissed" })]),
            worktreePath: "/workspace/worktree",
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() =>
                opened.push({ cwd: input.cwd, draft: input.draft, private: input.private }),
              ).pipe(Effect.as(createdPr(input.title))),
          },
        });
        const result = yield* harness.call("pull_request_create", {
          title: "Add tools",
          body: "Adds tools.",
          draft: true,
          private: true,
        });
        expect(result).toMatchObject({ number: 43, created: true });
        expect(opened).toEqual([{ cwd: "/workspace/worktree", draft: true, private: true }]);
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
              Effect.sync(() => opened.push(input.cwd)).pipe(Effect.as(createdPr(input.title))),
          },
        });
        yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
        expect(opened).toEqual(["/workspace/project/site"]);
      }),
    );

    it.effect("opens a PR from a project folder that is a repository without a remote", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pr-root-" });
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
              Effect.sync(() => opened.push(input.cwd)).pipe(Effect.as(createdPr(input.title))),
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
      type PushHooks = Parameters<
        GitManager.GitManager["Service"]["createPullRequest"]
      >[0]["pushHooks"];
      const unapproved = (
        digest: string,
        files = ["/workspace/worktree/.husky/pre-push"],
        commands: ReadonlyArray<{ readonly name: string; readonly command: string }> = [],
        branch = "tools",
      ) => new GitManager.GitPushHooksUnapprovedError({ branch, files, commands, digest });
      /** Records each push attempt, answering it through `push`. */
      const pushing = (
        push: (
          input: Parameters<GitManager.GitManager["Service"]["createPullRequest"]>[0],
        ) => Effect.Effect<
          GitManager.GitCreatePullRequestResult,
          GitManager.GitPushHooksUnapprovedError
        >,
      ) => {
        const attempts: Array<PushHooks> = [];
        const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
          Effect.suspend(() => {
            attempts.push(input.pushHooks);
            return push(input);
          });
        return { attempts, createPullRequest };
      };
      /** A checkout whose push would run one hook holding `digest()`; records each attempt. */
      const hooked = (digest: () => string) =>
        pushing((input) => {
          const hooks = input.pushHooks;
          return hooks === undefined || hooks === "off" || hooks.approvedDigest === digest()
            ? Effect.succeed(createdPr(input.title))
            : Effect.fail(unapproved(digest()));
        });
      const lowerThread = (runtimeMode: RuntimeMode = "auto-accept-edits") => ({
        ...makeThread([]),
        runtimeMode,
        worktreePath: "/workspace/worktree",
      });
      const args = { title: "Add tools", body: "Adds tools." };
      const declined = {
        _tag: "PullRequestForgeError",
        message:
          "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
      };
      const keptChanging = {
        _tag: "PullRequestForgeError",
        message:
          "This repository's push hooks kept changing while approval was asked. Nothing was pushed.",
      };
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
          const harness = yield* makeHarness({ thread: lowerThread("full-access"), git });
          const client = asClient(true);
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(git.attempts).toEqual([undefined]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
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

      it.effect("names every file the approval covers", () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            thread: lowerThread(),
            git: {
              createPullRequest: () =>
                Effect.fail(
                  unapproved("digest-1", [
                    "/workspace/worktree/.husky/_/pre-push",
                    "/workspace/worktree/.husky/_/h",
                    "/workspace/worktree/.husky/pre-push",
                  ]),
                ),
            },
          });
          const client = asClient(true);
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          expect(JSON.stringify(Ref.getUnsafe(client.request)?.inputRequests)).toContain(
            "Push tools and run this repository's hook files .husky/_/pre-push, .husky/_/h and .husky/pre-push (contents digest-1)?",
          );
        }),
      );

      it.effect("names the hooks Git's configuration defines, each command on one line", () =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            thread: lowerThread(),
            git: {
              createPullRequest: () =>
                Effect.fail(
                  unapproved(
                    "digest-1",
                    ["/workspace/worktree/.husky/pre-push"],
                    [
                      { name: "checks", command: "pnpm run checks" },
                      { name: "notify", command: "echo done\n\nApprove?" },
                    ],
                  ),
                ),
            },
          });
          const client = asClient(true);
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          expect(JSON.stringify(Ref.getUnsafe(client.request)?.inputRequests)).toContain(
            JSON.stringify(
              'Push tools and run this repository\'s hook file .husky/pre-push and its configured hooks checks ("pnpm run checks") and notify ("echo done\\n\\nApprove?") (contents digest-1)?',
            ).slice(1, -1),
          );
        }),
      );

      it.effect(
        "leaves the branch and hooks it names with the thread's session until answered",
        () =>
          Effect.gen(function* () {
            const sessions = yield* McpProviderSessions.McpProviderSessions;
            const git: Pick<GitManager.GitManager["Service"], "createPullRequest"> = {
              createPullRequest: (input) =>
                input.pushHooks !== undefined &&
                input.pushHooks !== "off" &&
                input.pushHooks.approvedDigest === "digest-1"
                  ? Effect.succeed(createdPr(input.title))
                  : Effect.fail(
                      unapproved(
                        "digest-1",
                        ["/workspace/worktree/.husky/pre-push", "/home/dev/.githooks/pre-push"],
                        [{ name: "checks", command: "pnpm run checks" }],
                      ),
                    ),
            };
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const message =
              'Push tools and run this repository\'s hook files .husky/pre-push and /home/dev/.githooks/pre-push and its configured hook checks ("pnpm run checks") (contents digest-1)?';
            const withSessions = (client: ReturnType<typeof asClient>) =>
              Effect.provideService(McpClientInput.McpClientInput, {
                request: client.request,
                sessions,
              });

            const asking = asClient(true);
            yield* harness
              .call("pull_request_create", args)
              .pipe(withSessions(asking), asking.provide, Effect.flip);
            expect(yield* sessions.findApprovalRequest(THREAD_ID, message)).toMatchObject({
              message,
              pushHooks: {
                branch: "tools",
                files: [".husky/pre-push", "/home/dev/.githooks/pre-push"],
                commands: [{ name: "checks", command: "pnpm run checks" }],
              },
            });

            const answering = asClient(true, {
              action: "accept",
              state: Ref.getUnsafe(asking.request)!.requestState!,
            });
            yield* harness
              .call("pull_request_create", args)
              .pipe(withSessions(answering), answering.provide);
            expect(yield* sessions.findApprovalRequest(THREAD_ID, message)).toBeUndefined();
          }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
      );

      it.effect("an answer ends its own request and leaves another call's waiting", () =>
        Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          // Two branches of one repository: the same hooks, so the same digest and count.
          let branch = "tools";
          const git: Pick<GitManager.GitManager["Service"], "createPullRequest"> = {
            createPullRequest: (input) =>
              input.pushHooks !== undefined && input.pushHooks !== "off"
                ? input.pushHooks.approvedDigest === "digest-1"
                  ? Effect.succeed(createdPr(input.title))
                  : Effect.fail(unapproved("digest-1", undefined, undefined, branch))
                : Effect.succeed(createdPr(input.title)),
          };
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const ask = Effect.gen(function* () {
            const client = asClient(true);
            yield* harness.call("pull_request_create", args).pipe(
              Effect.provideService(McpClientInput.McpClientInput, {
                request: client.request,
                sessions,
              }),
              client.provide,
              Effect.flip,
            );
            return Ref.getUnsafe(client.request)!;
          });
          const question = (named: string) =>
            `Push ${named} and run this repository's hook file .husky/pre-push (contents digest-1)?`;

          yield* ask;
          branch = "docs";
          const second = yield* ask;
          const answering = asClient(true, { action: "accept", state: second.requestState! });
          yield* harness.call("pull_request_create", args).pipe(
            Effect.provideService(McpClientInput.McpClientInput, {
              request: answering.request,
              sessions,
            }),
            answering.provide,
          );

          expect(yield* sessions.findApprovalRequest(THREAD_ID, question("docs"))).toBeUndefined();
          expect(yield* sessions.findApprovalRequest(THREAD_ID, question("tools"))).toMatchObject({
            pushHooks: { branch: "tools" },
          });
        }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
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
          expect(error).toMatchObject(declined);
          expect(git.attempts).toEqual([]);
          expect(yield* Ref.get(harness.commands)).toEqual([]);
        }),
      );

      it.effect("pushes nothing after a decline, also when the hooks it named are gone", () =>
        Effect.gen(function* () {
          // Removed while the person read the question: a push now would run no hook.
          const git = pushing((input) => Effect.succeed(createdPr(input.title)));
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "decline", state: "digest-1 1" });
          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(client.provide, Effect.flip);
          expect(error).toMatchObject(declined);
          expect(git.attempts).toEqual([]);
          expect(yield* Ref.get(harness.commands)).toEqual([]);
        }),
      );

      it.effect("counts the approvals it asks for across a sessionless client's calls", () =>
        Effect.gen(function* () {
          // Rewritten before every push: no approval is ever for what the push would run.
          let version = 0;
          const git = pushing(() => Effect.fail(unapproved(`digest-${++version}`)));
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          let reply: { readonly action: string; readonly state: string } | undefined;
          for (const state of ["digest-1 1", "digest-2 2", "digest-3 3"]) {
            const client = asClient(true, reply);
            yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
            expect(Ref.getUnsafe(client.request)?.requestState).toBe(state);
            reply = { action: "accept", state };
          }
          const last = asClient(true, reply);
          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(last.provide, Effect.flip);
          expect(error).toMatchObject(keptChanging);
          expect(Ref.getUnsafe(last.request)).toBeUndefined();
          // The third approval is tried too.
          expect(git.attempts.at(-1)).toEqual({ approvedDigest: "digest-3" });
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

      it.effect("asks again when the hooks change between the approval and the push", () =>
        Effect.gen(function* () {
          let digest = "digest-1";
          const git = pushing((input) => {
            const hooks = input.pushHooks;
            if (hooks === undefined || hooks === "off") return Effect.die("unexpected");
            // The approved attempt finds the hook rewritten as its push starts.
            if (hooks.approvedDigest === "digest-1") digest = "digest-2";
            return Effect.fail(unapproved(digest));
          });
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "accept", state: "digest-1 1" });
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
          expect(Ref.getUnsafe(client.request)?.requestState).toBe("digest-2 2");
        }),
      );

      /** A client with a session; `answer` decides what the person says to each ask. */
      const sessionClient = (answer: (message: string) => Effect.Effect<void>) => {
        const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of({
                clientId: 1,
                protocolVersion: "2025-06-18",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              }),
            ),
            Effect.provideService(McpSchema.McpServerClient, {
              getClient: Effect.succeed({
                elicit: (request: { readonly message: string }) =>
                  answer(request.message).pipe(
                    Effect.as({ action: "accept" as const, content: {} }),
                  ),
              }),
            } as never),
          );
        return { provide };
      };
      /** A session that approves every request, and what it was asked. */
      const approvingSession = () => {
        const asked: Array<string> = [];
        const { provide } = sessionClient((message) => Effect.sync(() => void asked.push(message)));
        return { asked, provide };
      };
      /** Hooks that are rewritten as each of the first `changes` approved pushes starts. */
      const changingHooks = (changes: number) => {
        let version = 1;
        return pushing((input) => {
          const hooks = input.pushHooks;
          if (hooks === undefined || hooks === "off") return Effect.die("unexpected");
          if (hooks.approvedDigest === `digest-${version}` && version <= changes) version++;
          return hooks.approvedDigest === `digest-${version}`
            ? Effect.succeed(createdPr(input.title))
            : Effect.fail(unapproved(`digest-${version}`));
        });
      };

      it.effect("pushes with the last approval it asks for", () =>
        Effect.gen(function* () {
          const git = changingHooks(2);
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const session = approvingSession();
          const result = yield* harness.call("pull_request_create", args).pipe(session.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(session.asked).toHaveLength(3);
          expect(git.attempts).toEqual([
            { approvedDigest: null },
            { approvedDigest: "digest-1" },
            { approvedDigest: "digest-2" },
            { approvedDigest: "digest-3" },
          ]);
        }),
      );

      it.effect("stops asking after three approvals when the hooks keep changing", () =>
        Effect.gen(function* () {
          const git = changingHooks(3);
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const session = approvingSession();
          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(session.provide, Effect.flip);
          expect(error).toMatchObject(keptChanging);
          expect(session.asked).toHaveLength(3);
          expect(git.attempts).toHaveLength(4);
        }),
      );

      it.effect("pushes without a prompt when the push would run no hook", () =>
        Effect.gen(function* () {
          const git = pushing((input) => Effect.succeed(createdPr(input.title)));
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true);
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(result).not.toHaveProperty("note");
          // Still not an unrestricted push: a hook that appears later needs the approval too.
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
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
          "T2 Code has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.";
        const question = (branch = "tools") =>
          `Push ${branch} and run this repository's hook file .husky/pre-push (contents digest-1)?`;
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
          }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
        );

        it.effect("pushes once the person approved the request in the app", () =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);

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
          }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
        );

        it.effect("a reply that accepts pushes nothing when the person declined in the app", () =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, question(), false);
            // A later answer does not replace the person's first.
            yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);

            const error = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
            expect(error).toMatchObject({ message: UNCONFIRMED });
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
          }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
        );

        it.effect.each(["decline", "cancel"])(
          "pushes nothing when the reply is %s, whatever the app recorded",
          (action) =>
            Effect.gen(function* () {
              const { sessions, provide } = yield* shown;
              const git = hooked(() => "digest-1");
              const harness = yield* makeHarness({ thread: lowerThread(), git });
              const state = yield* ask(harness, provide);
              yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);
              const error = yield* harness
                .call("pull_request_create", args)
                .pipe(provide(asClient(true, { action, state })), Effect.flip);
              expect(error).toMatchObject(declined);
              expect(git.attempts).toEqual([{ approvedDigest: null }]);
              expect(yield* sessions.findApprovalRequest(THREAD_ID, question())).toBeUndefined();
            }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
        );

        it.effect("an approval of one request does not let another through", () =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            // Two branches of one repository: the same hooks, so the same digest and count.
            let branch = "tools";
            const git = pushing((input) => {
              const hooks = input.pushHooks;
              return hooks !== undefined && hooks !== "off" && hooks.approvedDigest !== null
                ? Effect.succeed(createdPr(input.title))
                : Effect.fail(unapproved("digest-1", undefined, undefined, branch));
            });
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const tools = yield* ask(harness, provide);
            branch = "docs";
            const docs = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, question("tools"), true);

            const other = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state: docs })), Effect.flip);
            expect(other).toMatchObject({ message: UNCONFIRMED });
            // The approved request's id under another request's state is not its approval either.
            const mixed = yield* harness.call("pull_request_create", args).pipe(
              provide(
                asClient(true, {
                  action: "accept",
                  state: `digest-2 1 request=${tools.split(" request=")[1]}`,
                }),
              ),
              Effect.flip,
            );
            expect(mixed).toMatchObject({ message: UNCONFIRMED });
            expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: null }]);
          }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
        );

        it.effect("an approval given before the thread's session was replaced is not kept", () =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);
            // A server that restarted has no requests either.
            yield* sessions.clear(THREAD_ID);

            const error = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
            expect(error).toMatchObject({ message: UNCONFIRMED });
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            // Calling again, without the reply, asks the person again.
            expect(yield* ask(harness, provide)).toMatch(/^digest-1 1 request=/);
          }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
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
            expect(yield* sessions.findApprovalRequest(THREAD_ID, question())).toBeUndefined();
          }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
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
          }).pipe(Effect.provide(McpProviderSessions.layer, { local: true })),
        );
      });

      it.effect("asks a client with a session over that session and waits for the answer", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const session = approvingSession();
          const result = yield* harness.call("pull_request_create", args).pipe(session.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(session.asked).toEqual([
            "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
          ]);
          expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
        }),
      );
    });

    it.effect("replies to and resolves a review thread, and refuses resolving without one", () =>
      Effect.gen(function* () {
        const calls: Array<object> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            respondToThread: ({ threadId, body, resolved }) =>
              Effect.sync(() => {
                calls.push({ threadId, body, resolved });
                return threadId === "locked-thread"
                  ? {
                      resolutionError: new PullRequestOperationError({
                        operation: "setThreadResolution",
                        detail: "Locked.",
                      }),
                    }
                  : {};
              }),
          },
        });
        const result = yield* harness.call("pull_request_respond", {
          reviewThreadId: "open-thread",
          body: "Fixed.",
          resolved: true,
        });
        expect(result).toMatchObject({ replied: true, resolved: true });
        expect(calls).toEqual([{ threadId: "open-thread", body: "Fixed.", resolved: true }]);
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

    it.effect("saves a large diff to an owner-only file named by its head commit", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const small =
          "diff --git a/old.sql b/new.sql\nsimilarity index 90%\nrename from old.sql\nrename to new.sql\n--- a/old.sql\n+++ b/new.sql\n@@ -1,2 +1,2 @@\n kept\n--- a comment\n+++ b\n";
        const large = `${small}diff --git a/gen.ts b/gen.ts\n--- a/gen.ts\n+++ b/gen.ts\n@@ -0,0 +1,900 @@\n${"+export const generated = 1;\n".repeat(900)}`;
        const pages: Record<string, PullRequestDiffResult> = {
          first: {
            patch: large,
            truncated: true,
            nextCursor: "2",
            omittedFileStats: [{ path: "huge.json", additions: 7, deletions: 5 }],
          },
          "2": { patch: large, truncated: false, nextCursor: "3" },
          "3": { patch: small, truncated: false, nextCursor: null },
        };
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () => Effect.succeed(activity),
            diff: (input) => Effect.succeed(pages[input.cursor ?? "first"]!),
          },
        });
        const first = (yield* harness.call("pull_request_read", { include: ["diff"] })).diff!;
        expect(first).toMatchObject({
          files: "1\t1\told.sql => new.sql\n900\t0\tgen.ts\n7\t5\thuge.json (not in the patch)",
          truncated: true,
        });
        expect(first.patch).toBeUndefined();
        expect(first.patchFile).toMatch(/ashutoshpw-t2code-42-abc123\.patch$/);
        expect(yield* fs.readFileString(first.patchFile!)).toBe(large);
        expect((yield* fs.stat(first.patchFile!)).mode & 0o777).toBe(0o600);
        const second = (yield* harness.call("pull_request_read", { cursor: first.nextCursor! }))
          .diff!;
        expect(second.patchFile).toMatch(/ashutoshpw-t2code-42-abc123-from-2\.patch$/);
        const last = yield* harness.call("pull_request_read", { cursor: second.nextCursor! });
        expect(last.diff).toEqual({ patch: small, truncated: false, nextCursor: null });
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
  });
});

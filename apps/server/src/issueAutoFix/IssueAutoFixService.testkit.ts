import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueOperationError, IssueTrackerKind, type IssueDetail } from "@t3tools/contracts/issue";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  PullRequestUnavailableError,
  type PullRequestActionInput,
  type PullRequestDetail,
} from "@t3tools/contracts/pullRequest";
import { DEFAULT_PROVIDER_FALLBACK_POLICY } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as Issues from "../issue/IssueService.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Fallback from "../orchestration-v2/ProviderFallbackService.ts";
import * as ThreadIssues from "../orchestration-v2/ThreadIssueService.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Instances from "../provider/ProviderInstanceRegistry.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as PullRequests from "../pullRequest/PullRequestService.ts";
import * as Watches from "../pullRequest/PullRequestWatchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as Automation from "./IssueAutoFixService.ts";

export const projectId = ProjectId.make("project:test");
export const scope = {
  projectId,
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/app",
};
export const selection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "fast",
  options: [{ id: "effort", value: "low" }],
};
export const rule = {
  projectId,
  name: "Bugs",
  matcher: { titlePrefixes: ["[BUG]"] },
  modelPolicy: { deviceId: "laptop" },
};
export const issue = (key: string, title = "[BUG] Crash on login"): IssueDetail => ({
  ...scope,
  key,
  title,
  displayKey: "#" + key,
  body: "Repro",
  labels: [],
  author: null,
  assignees: [],
  url: "https://github.com/acme/app/issues/" + key,
  createdAt: "1969-12-01T00:00:00.000Z",
  updatedAt: "1969-12-01T00:00:00.000Z",
  closedAt: null,
  state: { category: "open", name: "Open" },
  states: [{ category: "closed", name: "Done" }],
  comments: [],
  commentCount: 0,
  commentsCursor: null,
  projectTitle: "App",
  writable: true,
  viewer: null,
  linkedPullRequests: [],
  events: [],
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: false,
    search: false,
  },
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
});
export function fixture({
  failFirstLink = false,
  failClose = false,
  realWorkspace = false,
  local = "env-local",
  remote = "away",
} = {}) {
  const entries = [issue("7")];
  const launches: Launch.ThreadLaunchInput[] = [];
  const linked: ThreadIssues.LinkThreadIssueInput[] = [];
  const comments: string[] = [];
  const changes: string[] = [];
  const actions: PullRequestActionInput[] = [];
  const watching: boolean[] = [];
  const removedWorktrees: Array<{ cwd: string; path: string; force?: boolean }> = [];
  const fresh: Partial<PullRequestDetail> = {};
  const faults = { failWatchOnce: false, failMergeOnce: false };
  const pr = {
    provider: "github",
    headRepositoryNameWithOwner: "acme/app",
    projectId,
    repository: "acme/app",
    number: 8,
    url: "https://github.com/acme/app/pull/8",
    headBranch: "autofix/issue-7-crash-on-login",
    baseBranch: "main",
    state: "open",
    mergeability: "mergeable",
    isDraft: false,
    headSha: "a".repeat(40),
    createdAt: "1970-01-01T00:01:00.000Z",
    checks: [{ status: "pending" }],
    viewerPermissions: { actions: ["merge", "delete-branch"] },
    mergeCapabilities: { squash: true },
  } as unknown as PullRequestDetail;
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    environmentDescriptor: {
      environmentId: EnvironmentId.make(local),
      label: local,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    settings: {
      providerFallbackByDevice: {
        laptop: { ...DEFAULT_PROVIDER_FALLBACK_POLICY, enabled: true, order: [selection] },
      },
    },
  });
  const deps = Layer.mergeAll(
    Layer.succeed(Issues.IssueService, {
      list: () =>
        Effect.succeed({ entries, errors: [], viewers: {}, trackers: [], nextCursors: {} }),
      projectScope: () => Effect.succeed(scope),
      detail: ({ key }) => Effect.succeed(entries.find((entry) => entry.key === key)!),
      comment: ({ body }) =>
        Effect.sync(() => {
          comments.push(body);
        }),
      setState: ({ state }) =>
        failClose
          ? Effect.fail(new IssueOperationError({ operation: "setState", detail: "Unavailable" }))
          : Effect.sync(() => {
              changes.push(state);
            }),
    } as Pick<
      Issues.IssueService["Service"],
      "list" | "projectScope" | "detail" | "comment" | "setState"
    > as Issues.IssueService["Service"]),
    Layer.succeed(ThreadIssues.ThreadIssueService, {
      unlink: ({ threadId }) =>
        Effect.sync(() => {
          const index = linked.findIndex((link) => link.threadId === threadId);
          if (index >= 0) linked.splice(index, 1);
          return { wasLinked: index >= 0 };
        }),
      linkedThreads: (key) =>
        Effect.succeed({
          threads: linked
            .filter((link) => link.ref.key === key.key)
            .map((link) => ({
              id: link.threadId,
              projectId,
              title: link.title,
              archivedAt: null,
              settled: false,
            })),
        }),
      link: (input) =>
        Effect.gen(function* () {
          if (failFirstLink) {
            failFirstLink = false;
            return yield* new Orchestrator.OrchestratorProjectionError({
              threadId: input.threadId,
            });
          }
          linked.push(input);
          return { alreadyLinked: false };
        }),
    }),
    Layer.effect(
      Launch.ThreadLaunchService,
      Effect.map(Launch.ThreadLaunchService, (real) =>
        Launch.ThreadLaunchService.of({
          ...real,
          checkWorktreeBase: ({ workspaceStrategy }) =>
            launches.some((item) => item.workspaceStrategy.branch === workspaceStrategy.branch)
              ? Effect.fail(
                  new Launch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "App",
                    branch: workspaceStrategy.branch!,
                  }),
                )
              : Effect.void,
          launch: (input) =>
            Effect.sync(() => {
              launches.push(input);
              const threadId = input.threadId!;
              return {
                threadId,
                projection: idleThreadProjection(liveThreadShell(threadId)),
                resumed: false,
              };
            }),
        }),
      ),
    ).pipe(Layer.provide(base)),

    realWorkspace
      ? Layer.empty
      : Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.map(Orchestrator.OrchestratorV2, (real) =>
            Orchestrator.OrchestratorV2.of({
              ...real,
              getThreadShell: (id) =>
                Effect.succeed({
                  ...liveThreadShell(id, { activeRunId: null }),
                  projectId,
                  branch: pr.headBranch,
                  worktreePath: "/tmp/worktrees/issue-7",
                  status: "completed" as const,
                  branchPullRequest: {
                    ...pr,
                    host: "github.com",
                    source: "created" as const,
                    linkedAt: "1970-01-01",
                    snapshot: null,
                  },
                }),
            }),
          ),
        ).pipe(Layer.provide(base)),
    Layer.succeed(PullRequests.PullRequestService, {
      addressedProject: () => Effect.undefined,
      detail: (_, options) => Effect.succeed(options?.bypassCache ? { ...pr, ...fresh } : pr),
      summary: () =>
        Effect.succeed({
          projectId,
          provider: pr.provider,
          repository: pr.repository,
          number: pr.number,
          title: "Fix login",
          url: pr.url,
          headBranch: pr.headBranch,
          baseBranch: pr.baseBranch,
          state: pr.state,
          updatedAt: pr.createdAt,
          checksState: null,
        }),
      runAction: (input) =>
        Effect.gen(function* () {
          if (input.action === "merge" && faults.failMergeOnce) {
            faults.failMergeOnce = false;
            return yield* new PullRequestUnavailableError({ reason: "cli-unauthenticated" });
          }
          actions.push(input);
          return undefined;
        }),
    } as Pick<
      PullRequests.PullRequestService["Service"],
      "addressedProject" | "detail" | "summary" | "runAction"
    > as PullRequests.PullRequestService["Service"]),
    Layer.succeed(Watches.PullRequestWatchService, {
      setWatching: (input) =>
        Effect.gen(function* () {
          if (faults.failWatchOnce) {
            faults.failWatchOnce = false;
            return yield* new PullRequestUnavailableError({ reason: "cli-unauthenticated" });
          }
          watching.push(input.autoFix === true);
          return {
            repository: pr.repository,
            number: pr.number,
            url: pr.url,
            host: "github.com",
            watching: input.watching,
            wasWatching: false,
          };
        }),
    }),
    realWorkspace
      ? Layer.empty
      : Layer.effect(
          GitVcsDriver.GitVcsDriver,
          Effect.map(GitVcsDriver.GitVcsDriver, (real) => {
            const remoteRefs = new Map<string, string>();
            let claimCounter = 0;
            return GitVcsDriver.GitVcsDriver.of({
              ...real,
              resolveCommit: () =>
                Effect.succeed({ commitSha: "1111111111111111111111111111111111111111" }),
              execute: (input) => {
                if (input.operation === "IssueAutoFixService.claimIssueTree") {
                  return Effect.succeed({
                    exitCode: 0 as never,
                    stdout: "2222222222222222222222222222222222222222\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                }
                if (input.operation === "IssueAutoFixService.claimIssueCommit") {
                  const sha = String(++claimCounter).padStart(40, "0");
                  return Effect.succeed({
                    exitCode: 0 as never,
                    stdout: sha + "\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                }
                if (input.operation === "IssueAutoFixService.claimIssue") {
                  const refspec = input.args.at(-1) ?? "";
                  const [sha = "", ref = ""] = refspec.split(":");
                  const created = !remoteRefs.has(ref);
                  if (created) remoteRefs.set(ref, sha);
                  return Effect.succeed({
                    exitCode: 0 as never,
                    stdout: created
                      ? `*\t${refspec}\t[new branch]\n`
                      : `=\t${refspec}\t[up to date]\n`,
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                }
                if (input.operation === "IssueAutoFixService.releaseClaim") {
                  const ref = (input.args.at(-1) ?? "").replace(/^:/, "");
                  const lease = input.args.find((arg) => arg.startsWith("--force-with-lease="));
                  const expectedSha = lease?.split(":")[1] ?? "";
                  if (remoteRefs.get(ref) === expectedSha) remoteRefs.delete(ref);
                  return Effect.succeed({
                    exitCode: 0 as never,
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                }
                if (input.operation === "IssueAutoFixService.verifyClaimOwner") {
                  const ref = input.args.at(-1) ?? "";
                  const sha = remoteRefs.get(ref);
                  return Effect.succeed({
                    exitCode: 0 as never,
                    stdout: sha ? `${sha}\t${ref}\n` : "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                }
                return real.execute(input);
              },
            });
          }),
        ).pipe(Layer.provide(base)),
    realWorkspace
      ? Layer.empty
      : Layer.succeed(ProjectStore.ProjectStoreV2, {
          getShell: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({
                    id: projectId,
                    title: "App",
                    workspaceRoot: "/tmp/repo",
                  } as unknown as import("@t3tools/contracts/orchestrationProject").OrchestrationProjectShell)
                : Option.none(),
            ),
        } as Pick<
          ProjectStore.ProjectStoreV2["Service"],
          "getShell"
        > as ProjectStore.ProjectStoreV2["Service"]),
    realWorkspace
      ? Layer.empty
      : Layer.succeed(TaskFolders.TaskFolders, {
          removeWorktree: (input) =>
            Effect.sync(() => {
              removedWorktrees.push({
                cwd: input.cwd,
                path: input.path,
                ...(input.force !== undefined ? { force: input.force } : {}),
              });
            }),
        } as Pick<
          TaskFolders.TaskFolders["Service"],
          "removeWorktree"
        > as TaskFolders.TaskFolders["Service"]),
    Layer.effect(
      Providers.ProviderRegistry,
      Effect.map(Providers.ProviderRegistry, (real) =>
        Providers.ProviderRegistry.of({
          ...real,
          getProviders: Effect.succeed([
            {
              instanceId: selection.instanceId,
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: "1",
              status: "ready" as const,
              auth: { status: "authenticated" as const },
              checkedAt: "1970-01-01",
              models: [
                { slug: selection.model, name: "Fast", isCustom: false, capabilities: null },
              ],
              skills: [],
              slashCommands: [],
            },
          ]),
        }),
      ),
    ).pipe(Layer.provide(Providers.layerEmpty)),
    Instances.layerEmpty,
  ).pipe(Layer.provideMerge(base));
  const peer = { reachable: false, busy: false, claimed: false };
  const peerLayer = Layer.merge(
    Layer.effect(
      PeerLinks.PeerLinks,
      Effect.map(PeerLinks.PeerLinks, (real) =>
        PeerLinks.PeerLinks.of({
          ...real,
          list: Effect.sync(() => [
            {
              environmentId: EnvironmentId.make(remote),
              label: "Away",
              urls: [],
              access: "read-only" as const,
              linkedAt: DateTime.makeUnsafe(0),
              expiresAt: DateTime.makeUnsafe(1000000),
              lastReachedAt: null,
              lastError: null,
              status: peer.reachable ? ("reachable" as const) : ("unreachable" as const),
            },
          ]),
        }),
      ),
    ),
    Layer.succeed(PeerMcpClient.PeerMcpClient, {
      call: ({ success }) => Schema.decodeEffect(success)(peer).pipe(Effect.orDie),
    }),
  );
  const layer = Automation.layer.pipe(
    Layer.provide(Fallback.layer),
    Layer.provide(peerLayer),
    Layer.provideMerge(deps),
  );
  return {
    layer,
    peer,
    entries,
    launches,
    linked,
    comments,
    changes,
    actions,
    watching,
    removedWorktrees,
    pr,
    fresh,
    faults,
  };
}

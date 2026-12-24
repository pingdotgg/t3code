import {
  type PullRequestActionInput,
  type PullRequestDetail,
  type PullRequestSummary,
  SourceControlProviderKind,
} from "@t3tools/contracts";
// oxlint-disable effecttsgo/node-builtin-import -- builds real git repositories on disk with synchronous writes and git child processes
import { driver as gitLabDriver } from "@t3tools/source-control-gitlab/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as HttpClient from "effect/http/HttpClient";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import type * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import type {
  ChangeRequest,
  GitActionProgressEvent,
  GitWorkflowProgress,
  GitPreparePullRequestThreadInput,
  ModelSelection,
  ServerProvider,
} from "@t3tools/contracts";

import {
  DEFAULT_SERVER_SETTINGS,
  CommandId,
  type GitStartCommitWorkflowInput,
  EventId,
  GitCommandError,
  MessageId,
  PullRequestOperationError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  SourceControlProviderError as SourceControlProviderFailure,
  TextGenerationError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  fromRunner,
  decodeJsonReply,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import {
  withGitCheckoutLease,
  withWorkspaceLease,
  withTurnStartLease,
} from "../workspace/workspaceLease.ts";
import type {
  SourceControlProvider,
  SourceControlRefSelector,
  SourceControlProviderContext,
} from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  backgroundPolicyTestLayer,
  pullRequestServiceTestLayer,
} from "../../testkit/PullRequestFixtures.ts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitManager from "./GitManager.ts";

/** A change request the fake host reports. Omitted fields read as an open, undated request. */
type FakeChangeRequest = Omit<ChangeRequest, "provider" | "state" | "updatedAt"> & {
  readonly state?: ChangeRequest["state"];
  readonly updatedAt?: string;
};

interface FakeProviderScenario {
  prListGate?: (head: string) => Effect.Effect<void>;
  onPrCreate?: Effect.Effect<void>;
  /** The kind the fake host reports itself as. */
  kind?: string;
  /** False for a host that opens every change request ready for review. */
  createsDraftChangeRequests?: boolean;
  /** The companion repository of a host with private change requests. */
  privateRemote?: { readonly url: string; readonly repository: string };
  /** Answers to successive change request listings, whatever their head selector. */
  prListSequence?: ReadonlyArray<ReadonlyArray<FakeChangeRequest>>;
  prListByHeadSelector?: Record<string, ReadonlyArray<FakeChangeRequest>>;
  prListSequenceByHeadSelector?: Record<string, ReadonlyArray<ReadonlyArray<FakeChangeRequest>>>;
  /** The answer to every listing the other lists leave unanswered. */
  prListOtherwise?: ReadonlyArray<FakeChangeRequest>;
  /** Answers to listings that name a repository; the lists above answer the others. */
  prListByRepository?: Record<string, ReadonlyArray<FakeChangeRequest>>;
  defaultBranch?: string;
  pullRequest?: FakeChangeRequest;
  repositoryCloneUrls?: Record<string, { url: string; sshUrl: string }>;
  failWith?: string;
  failAfterCalls?: number;
  /** Check out the pull request head from its pull ref: fast-forward only unless forced. */
  syncCheckoutWithPullHead?: boolean;
  /**
   * The host's `headBranchProbe`. By default the fake probes bare branch names, a hundred at a
   * time, or only the owner-qualified default branch, as GitHub does, so tests see GitManager
   * defer to the hook; null leaves the probe to GitManager.
   */
  headBranchProbe?: SourceControlProvider["Service"]["headBranchProbe"] | null;
}

type FakeProviderCall =
  | {
      readonly operation: "listChangeRequests";
      readonly headSelector: string;
      readonly state: string;
      readonly limit: number | undefined;
    }
  | {
      readonly operation: "createChangeRequest";
      readonly source: SourceControlRefSelector | undefined;
      readonly baseRefName: string;
      readonly headSelector: string;
      readonly title: string;
      readonly draft: unknown;
      readonly private?: boolean;
      readonly body?: string;
    }
  | { readonly operation: "getChangeRequest"; readonly reference: string }
  | {
      readonly operation: "checkoutChangeRequest";
      readonly reference: string;
      readonly force: boolean;
    }
  | { readonly operation: "getRepositoryCloneUrls"; readonly repository: string }
  | { readonly operation: "getDefaultBranch" }
  | {
      readonly operation: "retargetChangeRequest";
      readonly reference: string;
      readonly baseBranch: string;
    };

const decodeSavedStacks = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ layers: Schema.Array(Schema.Struct({ branch: Schema.String })) })),
  ),
);

const listed = (calls: ReadonlyArray<FakeProviderCall>) =>
  calls.flatMap((call) => (call.operation === "listChangeRequests" ? [call] : []));

const listedSelectors = (calls: ReadonlyArray<FakeProviderCall>) =>
  listed(calls).map((call) => call.headSelector);

const created = (calls: ReadonlyArray<FakeProviderCall>) =>
  calls.flatMap((call) =>
    call.operation === "createChangeRequest"
      ? [{ baseRefName: call.baseRefName, headSelector: call.headSelector }]
      : [],
  );

type FakeGitTextGeneration = TextGeneration.TextGeneration["Service"];

function runGitSyncForFakeCheckout(cwd: string, args: readonly string[]): void {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
  });
  if (result.status === 0) {
    return;
  }
  throw new Error(
    `Failed to simulate a host checkout with git ${args.join(" ")}: ${result.stderr?.trim() || "unknown error"}`,
  );
}
function makeTempDir(
  prefix: string,
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });
}

function removePath(
  targetPath: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.remove(targetPath, { recursive: true, force: true });
  });
}

function makeDirectory(
  dirPath: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(dirPath, { recursive: true });
  });
}

function runGit(
  cwd: string,
  args: readonly string[],
  allowNonZeroExit = false,
): Effect.Effect<
  {
    readonly exitCode: GitVcsDriver.ExecuteGitResult["exitCode"];
    readonly stdout: string;
    readonly stderr: string;
  },
  GitCommandError,
  GitVcsDriver.GitVcsDriver
> {
  return Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* git.execute({
      operation: "GitManager.test.runGit",
      cwd,
      args,
      allowNonZeroExit,
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  });
}

/** A committed repository and an empty bare remote, built once and copied into each test. */
class GitFixtureTemplates extends Context.Service<
  GitFixtureTemplates,
  { readonly repo: string; readonly bareRemote: string }
>()("t3/git/GitManager.test/GitFixtureTemplates") {}

const layerGitFixtureTemplates = Layer.effect(
  GitFixtureTemplates,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repo = yield* makeTempDir("t3code-git-template-");
    // An empty template skips copying git's sample hooks into every test repository.
    yield* runGit(repo, ["init", "--initial-branch=main", "--template="]);
    yield* fs.makeDirectory(NodePath.join(repo, ".git", "info"));
    yield* fs.makeDirectory(NodePath.join(repo, ".git", "hooks"));
    yield* runGit(repo, ["config", "user.email", "test@example.com"]);
    yield* runGit(repo, ["config", "user.name", "Test User"]);
    // Override global autocrlf on Windows for LF assertions, including linked worktrees.
    yield* runGit(repo, ["config", "core.autocrlf", "false"]);
    yield* fs.writeFileString(NodePath.join(repo, "README.md"), "hello\n");
    yield* runGit(repo, ["add", "README.md"]);
    yield* runGit(repo, ["commit", "-m", "Initial commit"]);
    const bareRemote = yield* makeTempDir("t3code-git-remote-template-");
    yield* runGit(bareRemote, ["init", "--bare", "--template="]);
    yield* fs.makeDirectory(NodePath.join(bareRemote, "hooks"), { recursive: true });
    return { repo, bareRemote };
  }),
);

function initRepo(
  cwd: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | GitFixtureTemplates> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const templates = yield* GitFixtureTemplates;
    for (const entry of [".git", "README.md"]) {
      yield* fs.copy(NodePath.join(templates.repo, entry), NodePath.join(cwd, entry));
    }
  });
}

function createBareRemote(): Effect.Effect<
  string,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Scope.Scope | GitFixtureTemplates
> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const templates = yield* GitFixtureTemplates;
    const remoteDir = yield* makeTempDir("t3code-git-remote-");
    yield* fs.copy(templates.bareRemote, remoteDir, { overwrite: true });
    return remoteDir;
  });
}

const createStackedBranches = Effect.fnUntraced(function* () {
  const cwd = yield* makeTempDir("t3code-stacked-base-");
  yield* initRepo(cwd);
  const remote = yield* createBareRemote();
  yield* runGit(cwd, ["remote", "add", "origin", remote]);
  yield* runGit(cwd, ["push", "-u", "origin", "main"]);
  for (const branch of ["stack/first", "stack/second", "stack/feature"]) {
    yield* runGit(cwd, ["checkout", "-b", branch]);
    const name = branch.slice("stack/".length);
    NodeFS.writeFileSync(NodePath.join(cwd, `${name}.txt`), `${name}\n`);
    yield* runGit(cwd, ["add", `${name}.txt`]);
    yield* runGit(cwd, ["commit", "-m", `Add ${name}`]);
    if (branch === "stack/feature") {
      NodeFS.writeFileSync(NodePath.join(cwd, "feature-test.txt"), "test\n");
      yield* runGit(cwd, ["add", "feature-test.txt"]);
      yield* runGit(cwd, ["commit", "-m", "Test feature"]);
    }
    yield* runGit(cwd, ["push", "-u", "origin", branch]);
  }
  return cwd;
});

function configureVisibleRemoteUrlWithLocalRewrite(
  cwd: string,
  remoteName: string,
  visibleUrl: string,
  localRemotePath: string,
): Effect.Effect<void, GitCommandError, GitVcsDriver.GitVcsDriver> {
  return Effect.gen(function* () {
    yield* runGit(cwd, ["config", `remote.${remoteName}.url`, visibleUrl]);
    yield* runGit(cwd, ["config", `url.${localRemotePath}.insteadOf`, visibleUrl]);
  });
}

function createTextGeneration(
  overrides: Partial<FakeGitTextGeneration> = {},
): TextGeneration.TextGeneration["Service"] {
  const implementation: FakeGitTextGeneration = {
    generateCommitMessage: (input) =>
      Effect.succeed({
        subject: "Implement stacked git actions",
        body: "",
        ...(input.includeBranch ? { branch: "feature/implement-stacked-git-actions" } : {}),
      }),
    generateCommitPlan: (input) =>
      Effect.succeed({
        commits: [
          {
            subject: "Implement stacked git actions",
            body: "",
            hunkIds: input.changeUnitSummary
              .split(/\r?\n/g)
              .map((line) => line.split("\t").at(0)?.trim() ?? "")
              .filter((hunkId) => hunkId.length > 0),
          },
        ],
      }),
    generatePrContent: () =>
      Effect.succeed({
        title: "Add stacked git actions",
        body: "## Summary\n- Add stacked git workflow\n\n## Testing\n- Not run",
      }),
    generateBranchName: () =>
      Effect.succeed({
        branch: "update-workflow",
      }),
    generateThreadTitle: () =>
      Effect.succeed({
        title: "Update workflow",
      }),
    generateReviewGuide: () => Effect.succeed({ stops: [] }),
    generateTranscriptionPostProcessing: () =>
      Effect.succeed({ transcription: "processed transcript" }),
    ...overrides,
  };

  return {
    generateCommitMessage: (input) =>
      implementation.generateCommitMessage(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateCommitMessage",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
    generateCommitPlan: (input) =>
      implementation.generateCommitPlan(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateCommitPlan",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
    generatePrContent: (input) =>
      implementation.generatePrContent(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generatePrContent",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
    generateBranchName: (input) =>
      implementation.generateBranchName(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateBranchName",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
    generateThreadTitle: (input) =>
      implementation.generateThreadTitle(input).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "fake text generation failed",
              ...(cause !== undefined ? { cause } : {}),
            }),
        ),
      ),
    generateReviewGuide: (input) => implementation.generateReviewGuide(input),
    generateTranscriptionPostProcessing: (input) =>
      implementation.generateTranscriptionPostProcessing(input),
  };
}

/**
 * A host that answers from the scenario and records what it was asked, so tests assert on the
 * selectors GitManager chose rather than on any host's wire format.
 */
function createFakeSourceControlProvider(scenario: FakeProviderScenario = {}): {
  service: SourceControlProvider["Service"];
  calls: FakeProviderCall[];
} {
  const kind = SourceControlProviderKind.make(scenario.kind ?? "github");
  const prListQueue = [...(scenario.prListSequence ?? [])];
  const prListQueueByHeadSelector = new Map(
    Object.entries(scenario.prListSequenceByHeadSelector ?? {}).map(([headSelector, values]) => [
      headSelector,
      [...values],
    ]),
  );
  const calls: FakeProviderCall[] = [];

  const record = (cwd: string, call: FakeProviderCall) =>
    Effect.suspend(() => {
      calls.push(call);
      return scenario.failWith && calls.length > (scenario.failAfterCalls ?? 0)
        ? Effect.fail(
            new SourceControlProviderFailure({
              provider: kind,
              operation: call.operation,
              cwd,
              detail: scenario.failWith,
            }),
          )
        : Effect.void;
    });

  const toChangeRequest = (summary: FakeChangeRequest): ChangeRequest => ({
    ...summary,
    provider: kind,
    state: summary.state ?? "open",
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    updatedAt:
      summary.updatedAt === undefined
        ? Option.none()
        : Option.some(DateTime.makeUnsafe(summary.updatedAt)),
  });

  const pullRequest = (): FakeChangeRequest =>
    scenario.pullRequest ?? {
      number: 101,
      title: "Pull request",
      url: "https://github.com/pingdotgg/codething-mvp/pull/101",
      baseRefName: "main",
      headRefName: "feature/pull-request",
      state: "open",
    };

  const checkout = (cwd: string, force: boolean) => {
    const headBranch = scenario.pullRequest?.headRefName;
    if (!headBranch) return;
    const existingBranch = NodeChildProcess.spawnSync(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${headBranch}`],
      { cwd },
    );
    if (scenario.syncCheckoutWithPullHead) {
      runGitSyncForFakeCheckout(cwd, [
        "fetch",
        "origin",
        `refs/pull/${scenario.pullRequest?.number}/head`,
      ]);
      if (existingBranch.status === 0) {
        runGitSyncForFakeCheckout(cwd, ["checkout", headBranch]);
        runGitSyncForFakeCheckout(
          cwd,
          force ? ["reset", "--hard", "FETCH_HEAD"] : ["merge", "--ff-only", "FETCH_HEAD"],
        );
      } else {
        runGitSyncForFakeCheckout(cwd, ["checkout", "-b", headBranch, "FETCH_HEAD"]);
      }
    } else if (existingBranch.status === 0) {
      runGitSyncForFakeCheckout(cwd, ["checkout", headBranch]);
    } else {
      runGitSyncForFakeCheckout(cwd, ["checkout", "-b", headBranch]);
    }
  };

  const headBranchProbe =
    scenario.headBranchProbe === null
      ? {}
      : {
          headBranchProbe:
            scenario.headBranchProbe ??
            (({ headSelectors, ownerHeadSelector }) => ({
              headSelectors: ownerHeadSelector
                ? [ownerHeadSelector]
                : headSelectors.filter((selector) => !selector.includes(":")),
              limit: 100,
            })),
        };

  return {
    service: {
      kind,
      createsDraftChangeRequests: scenario.createsDraftChangeRequests ?? true,
      ...(scenario.privateRemote === undefined
        ? {}
        : {
            privateChangeRequestRemote: () => Effect.succeed(scenario.privateRemote!),
          }),
      ...headBranchProbe,
      listChangeRequests: (input) =>
        record(input.cwd, {
          operation: "listChangeRequests",
          headSelector: input.headSelector,
          state: input.state,
          limit: input.limit,
        }).pipe(
          Effect.map(() =>
            (input.repository !== undefined
              ? (scenario.prListByRepository?.[input.repository] ?? [])
              : (prListQueueByHeadSelector.get(input.headSelector)?.shift() ??
                scenario.prListByHeadSelector?.[input.headSelector] ??
                prListQueue.shift() ??
                scenario.prListOtherwise ??
                [])
            ).map(toChangeRequest),
          ),
          Effect.tap(() => scenario.prListGate?.(input.headSelector) ?? Effect.void),
        ),
      createChangeRequest: (input) =>
        record(input.cwd, {
          operation: "createChangeRequest",
          source: input.source,
          baseRefName: input.baseRefName,
          headSelector: input.headSelector,
          title: input.title,
          draft: "draft" in input ? input.draft : undefined,
          ...(input.private === undefined ? {} : { private: input.private }),
          body: input.body ?? NodeFS.readFileSync(input.bodyFile, "utf8"),
        }).pipe(Effect.andThen(scenario.onPrCreate ?? Effect.void)),
      retargetChangeRequest: (input) =>
        record(input.cwd, {
          operation: "retargetChangeRequest",
          reference: input.reference,
          baseBranch: input.baseBranch,
        }),
      getDefaultBranch: (input) =>
        record(input.cwd, { operation: "getDefaultBranch" }).pipe(
          Effect.map(() => {
            const value = (scenario.defaultBranch ?? "main").trim();
            return value.length > 0 ? value : null;
          }),
        ),
      getChangeRequest: (input) =>
        record(input.cwd, { operation: "getChangeRequest", reference: input.reference }).pipe(
          Effect.map(() => toChangeRequest(pullRequest())),
        ),
      getRepositoryCloneUrls: (input) =>
        record(input.cwd, {
          operation: "getRepositoryCloneUrls",
          repository: input.repository,
        }).pipe(
          Effect.flatMap(() => {
            const repository = input.host ? `${input.host}/${input.repository}` : input.repository;
            const cloneUrls =
              scenario.repositoryCloneUrls?.[repository] ??
              (input.host === "github.com"
                ? scenario.repositoryCloneUrls?.[input.repository]
                : undefined);
            return cloneUrls
              ? Effect.succeed({ nameWithOwner: input.repository, ...cloneUrls })
              : Effect.fail(
                  new SourceControlProviderFailure({
                    provider: kind,
                    operation: "getRepositoryCloneUrls",
                    cwd: input.cwd,
                    detail: `Unexpected repository lookup: ${input.repository}`,
                  }),
                );
          }),
        ),
      createRepository: (input) =>
        Effect.fail(
          new SourceControlProviderFailure({
            provider: kind,
            operation: "createRepository",
            cwd: input.cwd,
            detail: `Unexpected repository create: ${input.repository}`,
          }),
        ),
      checkoutChangeRequest: (input) =>
        record(input.cwd, {
          operation: "checkoutChangeRequest",
          reference: input.reference,
          force: input.force ?? false,
        }).pipe(
          Effect.flatMap(() =>
            Effect.try({
              try: () => checkout(input.cwd, input.force ?? false),
              catch: (cause) =>
                new SourceControlProviderFailure({
                  provider: kind,
                  operation: "checkoutChangeRequest",
                  cwd: input.cwd,
                  detail: "Host checkout failed.",
                  cause,
                }),
            }),
          ),
        ),
    },
    calls,
  };
}

/**
 * Reads a template from the base tree the way a host would, without any host's own lookup
 * rules, so tests see which tree GitManager reads it from.
 */
const readFakeChangeRequestTemplate = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly treeish: string;
}) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* git
    .execute({
      operation: "GitManager.test.readTemplate",
      cwd: input.cwd,
      args: ["show", `${input.treeish}:.github/pull_request_template.md`],
      allowNonZeroExit: true,
    })
    .pipe(Effect.orDie);
  const template = result.stdout.trim();
  return result.exitCode === 0 && template.length > 0 ? Option.some(template) : Option.none();
});
function runStackedAction(
  manager: GitManager.GitManager["Service"],
  input: {
    cwd: string;
    action: "create_branch" | "commit" | "push" | "create_pr" | "commit_push" | "commit_push_pr";
    actionId?: string;
    commitMessage?: string;
    instructions?: string;
    splitCommits?: boolean;
    featureBranch?: boolean;
    branchName?: string;
    expectedBranch?: string | null;
    projectId?: ProjectId;
    forceWithLease?: boolean;
    filePaths?: readonly string[];
  },
  options?: Parameters<GitManager.GitManager["Service"]["runStackedAction"]>[1],
) {
  return manager.runStackedAction(
    {
      ...input,
      actionId: input.actionId ?? "test-action-id",
    },
    options,
  );
}

function preparePullRequestThread(
  manager: GitManager.GitManager["Service"],
  input: GitPreparePullRequestThreadInput,
) {
  return manager.preparePullRequestThread(input);
}

function makePullRequestSummary(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: ProjectId.make("project-1"),
    repository: "pingdotgg/codething-mvp",
    number: 7,
    title: "Feature",
    url: "https://github.com/pingdotgg/codething-mvp/pull/7",
    state: "open",
    isDraft: false,
    headBranch: "feature/unpushed",
    baseBranch: "main",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makePullRequestDetail(overrides: Partial<PullRequestDetail> = {}): PullRequestDetail {
  return {
    provider: SourceControlProviderKind.make("github"),
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    viewerPermissions: {
      actions: [],
      comment: true,
      resolve: false,
      verdicts: [],
      requestReviewers: false,
    },
    projectId: ProjectId.make("project"),
    projectTitle: "Project",
    workspaceRoot: "/workspace",
    repository: "acme/app",
    number: 1,
    title: "Pull request",
    body: "",
    url: "https://github.com/acme/app/pull/1",
    author: null,
    state: "open",
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    headBranch: "feature",
    baseBranch: "main",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    ...overrides,
  };
}

function makeManager(input?: {
  vcsProcess?: VcsProcess.VcsProcess["Service"];
  providerScenario?: FakeProviderScenario;
  pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  sourceControlProvider?: SourceControlProvider["Service"];
  /** Other forges, reached by kind, beside the one the checkout's remotes resolve to. */
  providersByKind?: Readonly<Record<string, SourceControlProvider["Service"]>>;
  resolvedSourceControlContext?: SourceControlProviderContext | null;
  sourceControlResolveCalls?: string[];
  sourceControlProviderAvailable?: boolean;
  textGeneration?: Partial<FakeGitTextGeneration>;
  providers?: ReadonlyArray<ServerProvider>;
  serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  setupScriptRunner?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"];
  defaultBranchRead?: Deferred.Deferred<void>;
  gitCommands?: string[];
  gitSpawnGate?: {
    readonly matches: (args: ReadonlyArray<string>) => boolean;
    readonly reached: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  seed?: Effect.Effect<
    void,
    ProjectionStore.ProjectionStoreV2Error | ProjectStore.ProjectStoreV2Error,
    ProjectionStore.ProjectionStoreV2 | ProjectStore.ProjectStoreV2
  >;
}) {
  const { service: fakeProvider, calls: providerCalls } = createFakeSourceControlProvider(
    input?.providerScenario,
  );
  const textGeneration = createTextGeneration(input?.textGeneration);
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-git-manager-test-",
  });

  const layerServerSettings = ServerSettings.ServerSettingsService.layerTest({
    createFeatureBranchOnMain: false,
    ...input?.serverSettings,
  });

  const gitCommands = input?.gitCommands;
  const gitSpawnGate = input?.gitSpawnGate;
  const watchesGitSpawns = gitCommands !== undefined || gitSpawnGate !== undefined;
  const layerGitDriverSpawner = watchesGitSpawns
    ? Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          return ChildProcessSpawner.make((command) => {
            // On Windows the driver starts git by its full path to git.exe.
            const args =
              command._tag === "StandardCommand" &&
              NodePath.parse(command.command).name.toLowerCase() === "git"
                ? command.args.map(String)
                : null;
            if (args !== null) gitCommands?.push(args.join(" "));
            if (args === null || gitSpawnGate === undefined || !gitSpawnGate.matches(args)) {
              return spawner.spawn(command);
            }
            return spawner
              .spawn(command)
              .pipe(
                Effect.tap((handle) =>
                  handle.exitCode.pipe(
                    Effect.andThen(Deferred.succeed(gitSpawnGate.reached, undefined)),
                    Effect.andThen(Deferred.await(gitSpawnGate.release)),
                  ),
                ),
              );
          });
        }),
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)))
    : Layer.empty;
  const defaultBranchRead = input?.defaultBranchRead;
  const gitVcsDriver = defaultBranchRead
    ? Layer.effect(
        GitVcsDriver.GitVcsDriver,
        GitVcsDriver.make.pipe(
          Effect.map((service) =>
            GitVcsDriver.GitVcsDriver.of({
              ...service,
              resolveDefaultBranchName: (cwd, remote) =>
                service
                  .resolveDefaultBranchName(cwd, remote)
                  .pipe(Effect.tap(Deferred.succeed(defaultBranchRead, undefined))),
            }),
          ),
        ),
      )
    : GitVcsDriver.layer;
  const layerVcsDriver = (watchesGitSpawns ? Layer.fresh(gitVcsDriver) : gitVcsDriver).pipe(
    Layer.provide(layerGitDriverSpawner),
    Layer.provideMerge(
      input?.vcsProcess ? Layer.succeed(VcsProcess.VcsProcess, input.vcsProcess) : VcsProcess.layer,
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(layerServerConfig),
  );
  const layerSourceControlRegistry = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    Effect.gen(function* () {
      const context = yield* Effect.context<GitVcsDriver.GitVcsDriver>();
      return (
        input?.sourceControlProvider ?? {
          ...fakeProvider,
          readChangeRequestTemplate: (template: { cwd: string; treeish: string }) =>
            readFakeChangeRequestTemplate(template).pipe(Effect.provideContext(context)),
        }
      );
    }).pipe(
      Effect.map((provider) =>
        SourceControlProviderRegistry.SourceControlProviderRegistry.of({
          resolveLink: (input) => Effect.succeed(provider.resolveLink?.(input)),
          get: (kind) => Effect.succeed(input?.providersByKind?.[kind] ?? provider),
          resolveHandle: (handleInput) => {
            input?.sourceControlResolveCalls?.push(handleInput.cwd);
            const kind = handleInput.context?.provider.kind;
            const other = kind === undefined ? undefined : input?.providersByKind?.[kind];
            return Effect.succeed(
              other === undefined
                ? { provider, context: input?.resolvedSourceControlContext ?? null }
                : { provider: other, context: handleInput.context ?? null },
            );
          },
          resolve: () => Effect.succeed(provider),
          isAvailable: () => Effect.succeed(input?.sourceControlProviderAvailable ?? true),
          discover: Effect.succeed([]),
        }),
      ),
    ),
  );

  const layerProviderRegistry = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
      ProviderRegistry.ProviderRegistry.of({
        ...empty,
        getProviders: Effect.succeed(input?.providers ?? []),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));

  const layerManager = Layer.mergeAll(
    Layer.succeed(TextGeneration.TextGeneration, textGeneration),
    pullRequestServiceTestLayer(input?.pullRequests),
    layerProviderRegistry,
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      input?.setupScriptRunner ?? {
        runForThread: () => Effect.succeed({ status: "no-script" as const }),
      },
    ),
    VcsProjectConfig.layer,
    layerServerSettings,
  ).pipe(
    Layer.provideMerge(layerSourceControlRegistry),
    Layer.provideMerge(layerVcsDriver),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

  return Effect.gen(function* () {
    const stores = yield* Layer.build(layerStores);
    if (input?.seed !== undefined) {
      yield* input.seed.pipe(Effect.provideContext(stores), Effect.orDie);
    }
    const manager = yield* GitManager.make.pipe(
      Effect.provide(layerManager),
      Effect.provideContext(stores),
    );
    return { manager, providerCalls };
  });
}

const asThreadId = (threadId: string) => threadId as ThreadId;

const layerGitManagerTest = layerGitFixtureTemplates.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-manager-test-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layerGitManagerTest)("GitManager", (it) => {
  it.effect.each([true, false])(
    "names a clean feature ref from the committed diff and repository policy (detached: %s)",
    (detached) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "development"]);
        const configDir = NodePath.join(repoDir, ".t3code");
        NodeFS.mkdirSync(configDir);
        const instructions = "Create feature branches as jm/feature/...";
        NodeFS.writeFileSync(NodePath.join(configDir, "commit-message.md"), instructions);
        NodeFS.writeFileSync(
          NodePath.join(configDir, "vcs.json"),
          JSON.stringify({ branchNaming: { defaultPrefix: null, preserveNamespaces: true } }),
        );
        yield* runGit(repoDir, ["add", ".t3code"]);
        yield* runGit(repoDir, ["commit", "-m", "Configure branch naming"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "development"]);
        yield* runGit(remoteDir, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/development"]);
        yield* runGit(repoDir, ["remote", "set-head", "origin", "development"]);
        yield* runGit(repoDir, ["checkout", "-b", "source-change"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\ndetached change\n");
        yield* runGit(repoDir, ["add", "README.md"]);
        yield* runGit(repoDir, ["commit", "-m", "Detached change"]);
        const detachedSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        );
        if (detached) {
          yield* runGit(repoDir, ["checkout", "--detach", detachedSha]);
          yield* runGit(repoDir, ["branch", "-D", "source-change"]);
        }

        let generatedPatch = "";
        let generatedPolicy: TextGeneration.CommitMessageGenerationInput["policy"];
        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: (input) =>
              Effect.sync(() => {
                generatedPatch = input.stagedPatch;
                generatedPolicy = input.policy;
                return {
                  subject: "Describe detached change",
                  body: "",
                  ...(input.includeBranch ? { branch: "jm/feature/detached-change" } : {}),
                };
              }),
          },
        });
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "create_branch",
          instructions: "Name this after the routing change.",
          featureBranch: true,
        });

        expect(result.branch).toEqual({
          status: "created",
          name: "jm/feature/detached-change",
        });
        expect(result.commit.status).toBe("skipped_not_requested");
        expect(result.toast.title).toBe("Created jm/feature/detached-change");
        const refsBeforeRepeat = (yield* runGit(repoDir, ["show-ref", "--heads"])).stdout;
        const repeated = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "create_branch",
          featureBranch: true,
          expectedBranch: detached ? null : "source-change",
        }).pipe(Effect.flip);
        expect(repeated.message).toContain("branch changed");
        expect((yield* runGit(repoDir, ["show-ref", "--heads"])).stdout).toBe(refsBeforeRepeat);
        expect(generatedPatch).toContain("detached change");
        expect(generatedPolicy?.commitInstructions).toContain(instructions);
        expect(generatedPolicy?.commitInstructions).toContain(
          "Name this after the routing change.",
        );
        expect(
          yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe("jm/feature/detached-change");
        expect(
          yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe(detachedSha);
      }),
  );

  it.effect.each(["create_branch", "commit_push", "commit_push_pr"] as const)(
    "rejects feature branch creation without any diff: %s",
    (action) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const { manager } = yield* makeManager();
        const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action,
          featureBranch: true,
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result))
          expect(result.failure.message).toContain("no working-tree changes or committed diff");
        expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(headBefore);
        expect(
          (yield* runGit(repoDir, ["branch", "--format=%(refname:short)"])).stdout.trim(),
        ).toBe("main");
      }),
  );

  it.effect.each([
    { action: "push", remoteMoved: false, logical: false },
    { action: "commit_push", remoteMoved: false, logical: false },
    { action: "push", remoteMoved: true, logical: false },
    { action: "commit_push", remoteMoved: true, logical: false },
    { action: "commit_push", remoteMoved: false, logical: true },
    { action: "commit_push", remoteMoved: true, logical: true },
  ] as const)(
    "force pushes rewritten history with a lease: %j",
    ({ action, remoteMoved, logical }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/rebased"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/rebased"]);

        NodeFS.writeFileSync(NodePath.join(repoDir, "history.txt"), "published\n");
        yield* runGit(repoDir, ["add", "history.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Published history"]);
        yield* runGit(repoDir, ["push"]);
        yield* runGit(repoDir, ["reset", "--hard", "HEAD~1"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "history.txt"), "rebased\n");
        yield* runGit(repoDir, ["add", "history.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Rebased history"]);

        if (action === "commit_push")
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "pending.txt"),
            "Commit this before pushing\n",
          );
        const concurrentHead = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
        if (remoteMoved)
          yield* runGit(remoteDir, [
            "--git-dir=.",
            "update-ref",
            "refs/heads/feature/rebased",
            concurrentHead,
          ]);
        const { manager } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action,
          forceWithLease: true,
          ...(action === "commit_push" && !logical
            ? { commitMessage: "Commit pending changes", splitCommits: false }
            : {}),
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(remoteMoved);
        if (Result.isSuccess(result)) expect(result.success.push.status).toBe("pushed");
        const localHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        const publishedHead = (yield* runGit(remoteDir, [
          "--git-dir=.",
          "rev-parse",
          "feature/rebased",
        ])).stdout.trim();
        expect(publishedHead).toBe(remoteMoved ? concurrentHead : localHead);
        expect((yield* runGit(repoDir, ["log", "-1", "--pretty=%s"])).stdout.trim()).toBe(
          action === "commit_push"
            ? logical
              ? "Implement stacked git actions"
              : "Commit pending changes"
            : "Rebased history",
        );
      }),
  );

  it.effect.each([
    { action: "push", remoteMoved: false, withoutUpstream: false },
    { action: "commit_push", remoteMoved: false, withoutUpstream: false },
    { action: "push", remoteMoved: true, withoutUpstream: false },
    { action: "push", remoteMoved: false, withoutUpstream: true },
    { action: "create_pr", remoteMoved: false, withoutUpstream: true },
    { action: "commit_push_pr", remoteMoved: false, withoutUpstream: true },
  ] as const)(
    "applies confirmed force pushes to stack publication with atomic leases: %j",
    ({ action, remoteMoved, withoutUpstream }) =>
      Effect.gen(function* () {
        const cwd = yield* createStackedBranches();
        const branches = ["stack/first", "stack/second", "stack/feature"];
        const remote = (yield* runGit(cwd, ["remote", "get-url", "origin"])).stdout.trim();
        const base = (yield* runGit(cwd, ["rev-parse", "main"])).stdout.trim();
        const top = (yield* runGit(cwd, ["rev-parse", "stack/feature"])).stdout.trim();
        const realProcess = yield* VcsProcess.VcsProcess;
        const { manager } = yield* makeManager({
          vcsProcess: {
            run: (input) =>
              Effect.gen(function* () {
                if (remoteMoved && input.args.includes("push") && input.args.includes("--atomic"))
                  yield* realProcess.run({
                    ...input,
                    args: [`--git-dir=${remote}`, "update-ref", "refs/heads/stack/second", top],
                  });
                return yield* realProcess.run(input);
              }),
          },
        });
        yield* manager.manageStack({ cwd, action: "adopt", base: "main", branches });
        yield* runGit(cwd, ["checkout", "stack/second"]);
        if (withoutUpstream) yield* runGit(cwd, ["branch", "--unset-upstream"]);
        for (const branch of branches.slice(0, 2))
          yield* runGit(cwd, [`--git-dir=${remote}`, "update-ref", `refs/heads/${branch}`, base]);
        const rejected = yield* runStackedAction(manager, { cwd, action: "push" }).pipe(
          Effect.result,
        );
        expect(Result.isFailure(rejected)).toBe(true);
        if (Result.isFailure(rejected)) {
          expect(rejected.failure.message).toContain("changed since the last stack sync");
          expect(rejected.failure._tag).toBe("GitManagerError");
          if (rejected.failure._tag === "GitManagerError") {
            expect(rejected.failure.reason).toBe("force-push-required");
            expect(rejected.failure.detail).toContain("stack/first, stack/second");
            expect(rejected.failure.detail).not.toContain("stack/feature");
          }
        }
        expect((yield* manager.stackStatus({ cwd, localOnly: true })).operation).toBeNull();
        for (const branch of branches.slice(0, 2))
          expect(
            (yield* runGit(cwd, [`--git-dir=${remote}`, "rev-parse", branch])).stdout.trim(),
          ).toBe(base);
        if (action === "commit_push" || action === "commit_push_pr")
          NodeFS.writeFileSync(
            NodePath.join(cwd, "pending.txt"),
            "Commit before publishing the stack\n",
          );
        const result = yield* runStackedAction(manager, {
          cwd,
          action,
          forceWithLease: true,
          ...(action === "commit_push" || action === "commit_push_pr"
            ? { commitMessage: "Commit pending stack changes", splitCommits: false }
            : {}),
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(remoteMoved);
        if (Result.isSuccess(result)) expect(result.success.push.status).toBe("pushed");
        if (remoteMoved) {
          expect(
            (yield* runGit(cwd, [`--git-dir=${remote}`, "rev-parse", "stack/first"])).stdout.trim(),
          ).toBe(base);
          expect(
            (yield* runGit(cwd, [
              `--git-dir=${remote}`,
              "rev-parse",
              "stack/second",
            ])).stdout.trim(),
          ).toBe(top);
          expect((yield* manager.stackStatus({ cwd, localOnly: true })).operation?.phase).toBe(
            "push",
          );
        } else {
          for (const branch of branches.slice(0, 2)) {
            const localHead = (yield* runGit(cwd, ["rev-parse", branch])).stdout.trim();
            expect(
              (yield* runGit(cwd, [`--git-dir=${remote}`, "rev-parse", branch])).stdout.trim(),
            ).toBe(localHead);
          }
          expect((yield* manager.stackStatus({ cwd, localOnly: true })).operation).toBeNull();
        }
        if (action === "commit_push" || action === "commit_push_pr")
          expect((yield* runGit(cwd, ["show", "stack/second:pending.txt"])).stdout.trim()).toBe(
            "Commit before publishing the stack",
          );
        expect(
          (yield* runGit(cwd, [`--git-dir=${remote}`, "rev-parse", "stack/feature"])).stdout.trim(),
        ).toBe(top);
        expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(
          "stack/second",
        );
      }),
  );

  it.effect("status skips PR inspection when the provider executable is unavailable", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-no-gh-probe"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-no-gh-probe"]);

      const { manager, providerCalls } = yield* makeManager({
        sourceControlProviderAvailable: false,
      });
      const logs: string[] = [];
      const logger = Logger.make<unknown, void>(({ message }) => {
        logs.push(String(message));
      });

      const status = yield* manager
        .status({ cwd: repoDir })
        .pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));

      expect(status.pr).toBeNull();
      expect(providerCalls).toHaveLength(0);
      expect(logs.some((message) => message.includes("PR lookup failed"))).toBe(false);
    }),
  );

  it.effect("status quietly skips PR inspection when no hosting provider is resolved", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { kind: "unknown" },
      });
      const logs: string[] = [];
      const logger = Logger.make<unknown, void>(({ message }) => {
        logs.push(String(message));
      });

      const status = yield* manager
        .status({ cwd: repoDir })
        .pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));

      expect(status.hasPrimaryRemote).toBe(false);
      expect(status.pr).toBeNull();
      expect(providerCalls).toHaveLength(0);
      expect(logs.some((message) => message.includes("PR lookup failed"))).toBe(false);
    }),
  );

  it.effect("regenerates multiple commit messages without changing source state", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/rewrite-messages"]);

      NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.txt"), "alpha source\n");
      yield* runGit(repoDir, ["add", "alpha.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Old alpha message"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "beta.txt"), "beta source\n");
      yield* runGit(repoDir, ["add", "beta.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Old beta message"]);

      NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.txt"), "alpha source\ndirty change\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "untracked\n");

      const generatedPatches: string[] = [];
      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedPatches.push(input.stagedPatch);
            expect(input.policy?.commitInstructions).toContain("Explain each migration step.");
            return Effect.succeed({
              subject: input.stagedPatch.includes("alpha source")
                ? "Describe alpha source"
                : "Describe beta source",
              body: "",
            });
          },
        },
      });

      const beforeHead = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
        Effect.map((result) => result.stdout.trim()),
      );
      const beforeTree = yield* runGit(repoDir, ["rev-parse", "HEAD^{tree}"]).pipe(
        Effect.map((result) => result.stdout.trim()),
      );
      const beforeStatus = yield* runGit(repoDir, ["status", "--porcelain=v1"]).pipe(
        Effect.map((result) => result.stdout),
      );

      const candidates = yield* manager.listRewriteableCommits({ cwd: repoDir });
      expect(candidates.branch).toBe("feature/rewrite-messages");
      expect(candidates.headSha).toBe(beforeHead);
      expect(candidates.commits.map((commit) => commit.subject)).toEqual([
        "Old alpha message",
        "Old beta message",
      ]);
      expect(candidates.commits.map((commit) => commit.files)).toEqual([
        ["alpha.txt"],
        ["beta.txt"],
      ]);

      const result = yield* manager.rewriteCommitMessages({
        cwd: repoDir,
        expectedHeadSha: candidates.headSha,
        instructions: "Explain each migration step.",
        commitShas: candidates.commits.map((commit) => commit.sha),
      });

      expect(result.previousHeadSha).toBe(beforeHead);
      expect(result.headSha).not.toBe(beforeHead);
      expect(result.rewrittenCount).toBe(2);
      expect(result.subjects).toEqual(["Describe alpha source", "Describe beta source"]);
      expect(generatedPatches).toHaveLength(2);
      expect(generatedPatches[0]).toContain("alpha source");
      expect(generatedPatches[0]).not.toContain("beta source");
      expect(generatedPatches[1]).toContain("beta source");
      expect(generatedPatches[1]).not.toContain("alpha source");
      expect(
        yield* runGit(repoDir, ["log", "-2", "--reverse", "--pretty=%s"]).pipe(
          Effect.map((gitResult) => gitResult.stdout.trim().split("\n")),
        ),
      ).toEqual(["Describe alpha source", "Describe beta source"]);
      expect(
        yield* runGit(repoDir, ["rev-parse", "HEAD^{tree}"]).pipe(
          Effect.map((gitResult) => gitResult.stdout.trim()),
        ),
      ).toBe(beforeTree);
      expect(
        yield* runGit(repoDir, ["status", "--porcelain=v1"]).pipe(
          Effect.map((gitResult) => gitResult.stdout),
        ),
      ).toBe(beforeStatus);
      expect(NodeFS.readFileSync(NodePath.join(repoDir, "alpha.txt"), "utf8")).toBe(
        "alpha source\ndirty change\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(repoDir, "untracked.txt"), "utf8")).toBe(
        "untracked\n",
      );
    }),
  );

  it.effect("offers feature-branch commits that are already published upstream", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);

      yield* runGit(repoDir, ["checkout", "-b", "feature/published-message"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "published\nfile.txt"), "published\n");
      yield* runGit(repoDir, ["add", "published\nfile.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Temporary message"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Empty published commit"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/published-message"]);

      const gitCommands: string[] = [];
      const { manager } = yield* makeManager({ gitCommands });
      const candidates = yield* manager.listRewriteableCommits({ cwd: repoDir });

      expect(candidates.commits.map((commit) => commit.subject)).toEqual([
        "Temporary message",
        "Empty published commit",
      ]);
      expect(candidates.commits.map((commit) => commit.files)).toEqual([
        ["published\nfile.txt"],
        [],
      ]);
      expect(gitCommands.filter((command) => command.includes("--name-only"))).toHaveLength(1);
    }),
  );

  it.effect("excludes base branch merges after rebasing unpublished commits", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);

      yield* runGit(repoDir, ["checkout", "-b", "feature/rebased-messages"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.txt"), "alpha\n");
      yield* runGit(repoDir, ["add", "alpha.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Feature alpha"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "beta.txt"), "beta\n");
      yield* runGit(repoDir, ["add", "beta.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Feature beta"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/rebased-messages"]);

      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "merged-change"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "base.txt"), "base\n");
      yield* runGit(repoDir, ["add", "base.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Base change"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, [
        "merge",
        "--no-ff",
        "merged-change",
        "-m",
        "Merge branch 'merged-change' into 'main'",
      ]);
      yield* runGit(repoDir, ["push", "origin", "main"]);

      yield* runGit(repoDir, ["checkout", "feature/rebased-messages"]);
      yield* runGit(repoDir, ["rebase", "main"]);

      const { manager } = yield* makeManager();
      const candidates = yield* manager.listRewriteableCommits({ cwd: repoDir });

      expect(candidates.commits.map((commit) => commit.subject)).toEqual([
        "Feature alpha",
        "Feature beta",
      ]);
    }),
  );

  it.effect("rewrites one earlier message while preserving descendant messages", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/rewrite-one-message"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
      yield* runGit(repoDir, ["add", "first.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Replace this message"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "second.txt"), "second\n");
      yield* runGit(repoDir, ["add", "second.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Keep this descendant message"]);

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () =>
            Effect.succeed({ subject: "Describe the first file", body: "" }),
        },
      });
      const candidates = yield* manager.listRewriteableCommits({ cwd: repoDir });
      yield* manager.rewriteCommitMessages({
        cwd: repoDir,
        expectedHeadSha: candidates.headSha,
        commitShas: [candidates.commits[0]!.sha],
      });

      expect(
        yield* runGit(repoDir, ["log", "-2", "--reverse", "--pretty=%s"]).pipe(
          Effect.map((result) => result.stdout.trim().split("\n")),
        ),
      ).toEqual(["Describe the first file", "Keep this descendant message"]);
    }),
  );

  it.effect("rejects a rewrite when HEAD changed after candidates were loaded", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/stale-rewrite"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
      yield* runGit(repoDir, ["add", "first.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "First message"]);

      const { manager } = yield* makeManager();
      const candidates = yield* manager.listRewriteableCommits({ cwd: repoDir });
      NodeFS.writeFileSync(NodePath.join(repoDir, "second.txt"), "second\n");
      yield* runGit(repoDir, ["add", "second.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Second message"]);

      const exit = yield* Effect.exit(
        manager.rewriteCommitMessages({
          cwd: repoDir,
          expectedHeadSha: candidates.headSha,
          commitShas: [candidates.commits[0]!.sha],
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
          Effect.map((gitResult) => gitResult.stdout.trim()),
        ),
      ).toBe("Second message");
    }),
  );

  it.effect("discovers adoption candidates without contacting the review host", () =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      const { manager, providerCalls } = yield* makeManager();
      const status = yield* manager.stackStatus({ cwd });
      expect(status.managed).toBe(false);
      expect(status.layers.length).toBeGreaterThan(0);
      expect(providerCalls).toEqual([]);
    }),
  );

  it.effect.each([
    "adopt",
    "edit",
    "update",
    "untrack",
    "status",
    "commit",
    "create_branch",
    "rewrite",
  ] as const)("keeps local Git UI operations independent of remote lookups: %s", (mode) =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      const commands: string[] = [];
      const { manager, providerCalls } = yield* makeManager({
        gitCommands: commands,
        providerScenario: { failWith: "Remote is unavailable" },
      });
      const branches = ["stack/first", "stack/second", "stack/feature"];
      if (mode !== "adopt")
        yield* manager.manageStack({ cwd, action: "adopt", base: "main", branches });
      providerCalls.length = 0;
      commands.length = 0;
      if (mode === "status") {
        expect((yield* manager.stackStatus({ cwd, localOnly: true })).layers).toHaveLength(3);
      } else if (mode === "commit" || mode === "create_branch") {
        NodeFS.writeFileSync(NodePath.join(cwd, "local-change.txt"), "local change\n");
        yield* runStackedAction(manager, {
          cwd,
          action: mode,
          commitMessage: "Local change",
          splitCommits: false,
        });
      } else if (mode === "rewrite") {
        const candidates = yield* manager.listRewriteableCommits({ cwd });
        yield* manager.rewriteCommitMessages({
          cwd,
          expectedHeadSha: candidates.headSha,
          commitShas: [candidates.commits[0]!.sha],
        });
      } else {
        yield* manager.manageStack({ cwd, action: mode, base: "main", branches });
      }
      expect(providerCalls).toEqual([]);
      expect(commands.filter((command) => /\b(fetch|ls-remote|pull|push)\b/.test(command))).toEqual(
        [],
      );
    }),
  );

  it.effect("runs hooks.afterPush after pushing and concurrently with PR creation", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/after-push-hook"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      const prStarted = yield* Deferred.make<void>();
      const realProcess = yield* VcsProcess.VcsProcess;
      const hookFinishedMarker = NodePath.join(remoteDir, "hook-finished");
      const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
      const hookCommands = [
        `git --git-dir=${shellQuote(remoteDir)} rev-parse refs/heads/feature/after-push-hook >/dev/null`,
        `printf '%s\\n' complete >${shellQuote(hookFinishedMarker)}`,
      ];
      NodeFS.mkdirSync(NodePath.join(repoDir, ".t3code"));
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".t3code", "vcs.json"),
        JSON.stringify({ hooks: { afterPush: hookCommands } }),
      );
      NodeFS.writeFileSync(NodePath.join(repoDir, "after-push.txt"), "after push\n");
      yield* runGit(repoDir, ["add", ".t3code/vcs.json", "after-push.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Exercise after-push hook"]);

      const { manager } = yield* makeManager({
        vcsProcess: {
          run: (input) =>
            input.operation === "GitManager.runAfterPushHook"
              ? Deferred.await(prStarted).pipe(Effect.andThen(realProcess.run(input)))
              : realProcess.run(input),
        },
        providerScenario: {
          onPrCreate: Deferred.succeed(prStarted, undefined).pipe(Effect.asVoid),
          prListSequence: [
            [],
            [
              {
                number: 305,
                title: "Exercise after-push hook",
                url: "https://github.com/pingdotgg/codething-mvp/pull/305",
                baseRefName: "main",
                headRefName: "feature/after-push-hook",
              },
            ],
          ],
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "create_pr",
      });

      expect(result.push.status).toBe("pushed");
      expect(result.pr.status).toBe("created");
      expect(NodeFS.readFileSync(hookFinishedMarker, "utf8")).toBe("complete\n");
    }),
  );

  it.effect.each([
    "publish",
    "update",
    "continue",
    "top",
    "lazy-update",
    "lazy-single",
    "extend-push",
    "extend-update",
  ] as const)("limits the post-push lifecycle to publishing actions via %s", (mode) =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      const branches =
        mode === "lazy-single"
          ? ["stack/feature"]
          : ["stack/first", "stack/second", "stack/feature"];
      if (mode === "lazy-single")
        yield* runGit(cwd, ["branch", "-D", "stack/first", "stack/second"]);
      const scenario: FakeProviderScenario = {
        prListByHeadSelector: Object.fromEntries(
          branches.map((branch, index) => [
            branch,
            [
              {
                number: index + 1,
                title: branch,
                url: `https://github.com/example/repo/pull/${index + 1}`,
                headRefName: branch,
                baseRefName: branches[index - 1] ?? "main",
                state: "open" as const,
                isCrossRepository: false,
              },
            ],
          ]),
        ),
      };
      const { service, calls } = createFakeSourceControlProvider(scenario);
      const recorded: string[] = [];
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          recordBranchBase: ({ branch }) =>
            Effect.sync(() => {
              recorded.push(branch);
            }),
          getChangeRequest: (input) =>
            service.getChangeRequest(input).pipe(
              Effect.map((pr) => ({
                ...pr,
                baseRefName:
                  mode === "update" ||
                  mode === "lazy-update" ||
                  mode === "lazy-single" ||
                  mode === "extend-update"
                    ? "outdated-base"
                    : input.reference.endsWith("/3")
                      ? "stack/second"
                      : input.reference.endsWith("/2")
                        ? "stack/first"
                        : "main",
              })),
            ),
        },
      });
      const marker = NodePath.join(cwd, ".git", "after-push-branches");
      NodeFS.appendFileSync(NodePath.join(cwd, ".git", "info", "exclude"), "\n.t3code/vcs.json\n");
      NodeFS.mkdirSync(NodePath.join(cwd, ".t3code"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(cwd, ".t3code", "vcs.json"),
        JSON.stringify({
          hooks: {
            afterPush: [
              [
                process.execPath,
                "-e",
                "const cp=require('node:child_process');require('node:fs').appendFileSync(process.argv[1],cp.execFileSync('git',['branch','--show-current'],{encoding:'utf8'}));",
                marker,
              ],
            ],
          },
        }),
      );
      const remoteBefore = (yield* runGit(cwd, ["ls-remote", "origin"])).stdout;
      const current =
        mode === "top" ||
        mode === "lazy-single" ||
        mode === "continue" ||
        mode === "extend-push" ||
        mode === "extend-update"
          ? "stack/feature"
          : "stack/second";
      yield* runGit(cwd, ["checkout", current]);
      if (mode === "lazy-update" || mode === "lazy-single") {
        const detected = yield* manager.stackStatus({ cwd });
        expect(detected.managed).toBe(false);
        expect(detected.layers.map((layer) => layer.branch)).toEqual(branches);
        expect(NodeFS.existsSync(NodePath.join(cwd, ".git/t3-branch-stacks.json"))).toBe(false);
        const initialized = yield* manager.manageStack({
          cwd,
          action: "update",
          expectedBranch: current,
        });
        expect(initialized.managed).toBe(true);
        expect(initialized.layers.map((layer) => layer.branch)).toEqual(branches);
        expect(recorded).toEqual([]);
      } else {
        yield* manager.manageStack({
          cwd,
          action: "adopt",
          base: "main",
          branches:
            mode === "extend-push" || mode === "extend-update" ? ["stack/feature"] : branches,
        });
      }
      if (mode === "continue") yield* runGit(cwd, ["checkout", "stack/second"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "review-fix.txt"), "fix\n");
      yield* runGit(cwd, ["add", "review-fix.txt"]);
      yield* runGit(cwd, ["commit", "-m", "Review fix"]);
      if (mode === "continue") yield* runGit(cwd, ["checkout", current]);
      if (mode === "publish" || mode === "top" || mode === "extend-push")
        yield* runStackedAction(manager, { cwd, action: "push" });
      else if (
        mode === "update" ||
        mode === "lazy-update" ||
        mode === "lazy-single" ||
        mode === "extend-update"
      )
        yield* manager.manageStack({ cwd, action: "update" });
      else {
        const remote = (yield* runGit(cwd, ["remote", "get-url", "origin"])).stdout.trim();
        yield* runGit(cwd, [
          `--git-dir=${remote}`,
          "config",
          "receive.denyNonFastForwards",
          "true",
        ]);
        yield* runStackedAction(manager, { cwd, action: "push" }).pipe(Effect.flip);
        expect(NodeFS.existsSync(marker)).toBe(false);
        expect(recorded).toEqual([]);
        yield* runGit(cwd, [
          `--git-dir=${remote}`,
          "config",
          "receive.denyNonFastForwards",
          "false",
        ]);
        yield* manager.manageStack({ cwd, action: "continue" });
      }
      if (mode === "extend-push" || mode === "extend-update") {
        const saved = decodeSavedStacks(
          NodeFS.readFileSync(NodePath.join(cwd, ".git/t3-branch-stacks.json"), "utf8"),
        );
        expect(saved).toHaveLength(1);
        expect(saved[0]?.layers.map((layer) => layer.branch)).toEqual(branches);
      }
      const expected =
        mode === "top" || mode === "extend-push"
          ? ["stack/feature"]
          : mode === "publish"
            ? ["stack/second"]
            : mode === "continue"
              ? ["stack/second", "stack/feature"]
              : [];
      expect(
        NodeFS.existsSync(marker) ? NodeFS.readFileSync(marker, "utf8").trim().split("\n") : [],
      ).toEqual(expected);
      expect(recorded).toEqual(expected);
      expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(current);
      const callsBeforeUpdate = calls.length;
      const refreshedStack = yield* manager.manageStack({ cwd, action: "update" });
      if (mode === "update") {
        expect(calls.slice(callsBeforeUpdate)).toEqual([]);
        expect(refreshedStack.layers.map((layer) => layer.branch)).toEqual(branches);
      }
      expect(
        NodeFS.existsSync(marker) ? NodeFS.readFileSync(marker, "utf8").trim().split("\n") : [],
      ).toEqual(expected);
      expect(recorded).toEqual(expected);
      if (
        mode === "update" ||
        mode === "lazy-update" ||
        mode === "lazy-single" ||
        mode === "extend-update"
      ) {
        expect((yield* runGit(cwd, ["ls-remote", "origin"])).stdout).toBe(remoteBefore);
        expect(calls.filter((call) => call.operation === "retargetChangeRequest")).toEqual([]);
      }
    }),
  );

  it.effect("runs argv-style hooks.afterPush commands sequentially", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/argv-after-push-hook"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const firstMarker = NodePath.join(remoteDir, "argv-first");
      const finalMarker = NodePath.join(remoteDir, "argv-final");
      NodeFS.mkdirSync(NodePath.join(repoDir, ".t3code"));
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".t3code", "vcs.json"),
        JSON.stringify({
          hooks: {
            afterPush: [
              [
                process.execPath,
                "-e",
                `require("node:fs").writeFileSync(process.argv[1], "first")`,
                firstMarker,
              ],
              [
                process.execPath,
                "-e",
                `const fs = require("node:fs"); if (fs.readFileSync(process.argv[1], "utf8") !== "first") process.exit(2); fs.writeFileSync(process.argv[2], process.argv[3])`,
                firstMarker,
                finalMarker,
                "argument with spaces",
              ],
            ],
          },
        }),
      );
      NodeFS.writeFileSync(NodePath.join(repoDir, "argv-after-push.txt"), "after push\n");
      yield* runGit(repoDir, ["add", ".t3code/vcs.json", "argv-after-push.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Exercise argv after-push hooks"]);

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "push",
      });

      expect(result.push.status).toBe("pushed");
      expect(NodeFS.readFileSync(finalMarker, "utf8")).toBe("argument with spaces");
    }),
  );

  it.effect.each([
    {
      command: "printf 'Compilation failed: missing module' >&2; printf 'build output'; exit 7",
      diagnostics: "stderr:\nCompilation failed: missing module\n\nstdout:\nbuild output",
    },
    {
      command: "printf 'Compilation failed on stdout'; exit 7",
      diagnostics: "stdout:\nCompilation failed on stdout",
    },
    { command: "exit 7", diagnostics: "" },
    {
      command: "printf '%02001d' 0 >&2; printf '%02001d' 1; exit 7",
      diagnostics: `stderr:\n${"0".repeat(990)}\n\nstdout:\n${"0".repeat(990)}`,
    },
    {
      command: [
        process.execPath,
        "-e",
        "console.log('started'); console.error('failed'); process.exit(7)",
      ],
      diagnostics: "stderr:\nfailed\n\nstdout:\nstarted",
    },
  ])(
    "fails the action and stops remaining hooks.afterPush commands ($command)",
    ({ command, diagnostics }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/failing-after-push-hook"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        const skippedMarker = NodePath.join(remoteDir, "skipped-after-hook-failure");
        const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
        NodeFS.mkdirSync(NodePath.join(repoDir, ".t3code"));
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".t3code", "vcs.json"),
          JSON.stringify({
            hooks: {
              afterPush:
                typeof command === "string"
                  ? [command, `touch ${shellQuote(skippedMarker)}`]
                  : [
                      command,
                      [
                        process.execPath,
                        "-e",
                        `require('node:fs').writeFileSync(process.argv[1], '')`,
                        skippedMarker,
                      ],
                    ],
            },
          }),
        );
        yield* runGit(repoDir, ["add", ".t3code/vcs.json"]);
        yield* runGit(repoDir, ["commit", "-m", "Configure failing after-push hook"]);

        const { manager } = yield* makeManager();
        const error = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "push",
        }).pipe(Effect.flip);

        expect(error.message).toBe(
          `Git manager failed in runAfterPushHook: The configured hooks.afterPush command ${JSON.stringify(command)} failed with exit code 7 (cwd: ${JSON.stringify(repoDir)}).${diagnostics ? `\n\n${diagnostics}` : ""}`,
        );
        expect(NodeFS.existsSync(skippedMarker)).toBe(false);
        expect(
          yield* runGit(remoteDir, [
            "--git-dir=.",
            "show-ref",
            "--verify",
            "refs/heads/feature/failing-after-push-hook",
          ]).pipe(Effect.map((output) => output.exitCode)),
        ).toBe(0);
      }),
  );

  it.effect("does not run hooks.afterPush when no push was needed", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/skipped-after-push-hook"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const marker = NodePath.join(remoteDir, "unexpected-after-push");
      const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
      NodeFS.mkdirSync(NodePath.join(repoDir, ".t3code"));
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".t3code", "vcs.json"),
        JSON.stringify({
          hooks: { afterPush: [`touch ${shellQuote(marker)}`] },
        }),
      );
      yield* runGit(repoDir, ["add", ".t3code/vcs.json"]);
      yield* runGit(repoDir, ["commit", "-m", "Configure skipped after-push hook"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/skipped-after-push-hook"]);

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "push",
      });

      expect(result.push.status).toBe("skipped_up_to_date");
      expect(NodeFS.existsSync(marker)).toBe(false);
    }),
  );

  it.effect("create_pr fetches the pushed branch from a single-branch clone", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, [
        "config",
        "--replace-all",
        "remote.origin.fetch",
        "+refs/heads/main:refs/remotes/origin/main",
      ]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["fetch", "origin"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/single-branch-pr"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "single-branch.txt"), "single branch\n");
      yield* runGit(repoDir, ["add", "single-branch.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Create single-branch PR"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [],
            [
              {
                number: 304,
                title: "Create single-branch PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/304",
                baseRefName: "main",
                headRefName: "feature/single-branch-pr",
              },
            ],
          ],
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "create_pr",
      });

      expect(result.push).toMatchObject({
        status: "pushed",
        upstreamBranch: "origin/feature/single-branch-pr",
        setUpstream: true,
      });
      expect(result.pr.status).toBe("created");
      expect(result.pr.number).toBe(304);
      expect(created(providerCalls)).toEqual([
        { baseRefName: "main", headSelector: "feature/single-branch-pr" },
      ]);
      expect(
        yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"], true).pipe(
          Effect.map((output) => ({ exitCode: output.exitCode, upstream: output.stdout.trim() })),
        ),
      ).toEqual({
        exitCode: 0,
        upstream: "origin/feature/single-branch-pr",
      });
      expect(
        yield* runGit(repoDir, ["rev-parse", "refs/remotes/origin/feature/single-branch-pr"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe(
        yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      );
    }),
  );

  it.effect(
    "creates a branch-only feature ref from a detached diff with external symlinked instructions",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "development"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "development"]);
        yield* runGit(remoteDir, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/development"]);
        yield* runGit(repoDir, ["remote", "set-head", "origin", "development"]);
        yield* runGit(repoDir, ["checkout", "-b", "source-change"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\ndetached change\n");
        yield* runGit(repoDir, ["add", "README.md"]);
        yield* runGit(repoDir, ["commit", "-m", "Detached change"]);
        const detachedSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        );
        yield* runGit(repoDir, ["checkout", "--detach", detachedSha]);
        yield* runGit(repoDir, ["branch", "-D", "source-change"]);

        const sharedConfigDir = yield* makeTempDir("t3code-shared-instructions-");
        const instructions = "Create feature branches as jm/feature/...";
        NodeFS.writeFileSync(NodePath.join(sharedConfigDir, "commit-message.md"), instructions);
        NodeFS.writeFileSync(
          NodePath.join(sharedConfigDir, "vcs.json"),
          JSON.stringify({ branchNaming: { defaultPrefix: null, preserveNamespaces: true } }),
        );
        NodeFS.symlinkSync(sharedConfigDir, NodePath.join(repoDir, ".t3code"), "junction");

        let generatedPatch = "";
        let generatedPolicy: TextGeneration.CommitMessageGenerationInput["policy"];
        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: (input) =>
              Effect.sync(() => {
                generatedPatch = input.stagedPatch;
                generatedPolicy = input.policy;
                return {
                  subject: "Describe detached change",
                  body: "",
                  ...(input.includeBranch ? { branch: "jm/feature/detached-change" } : {}),
                };
              }),
          },
        });
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "create_branch",
          featureBranch: true,
        });

        expect(result.branch).toEqual({
          status: "created",
          name: "jm/feature/detached-change",
        });
        expect(generatedPolicy?.commitInstructions).toContain(instructions);
        expect(result.commit.status).toBe("skipped_not_requested");
        expect(result.toast.title).toBe("Created jm/feature/detached-change");
        expect(generatedPatch).toContain("detached change");
        expect(
          yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe("jm/feature/detached-change");
        expect(
          yield* runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe(detachedSha);
      }),
  );

  it.effect.each(["create_branch", "prepare", "explicit", "untracked", "lower"] as const)(
    "extends the dirty stack tip only for the create branch action: %s",
    (mode) =>
      Effect.gen(function* () {
        const cwd = yield* createStackedBranches();
        const branches = ["stack/first", "stack/second", "stack/feature"];
        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: () =>
              Effect.succeed({ subject: "New change", body: "", branch: "new-change" }),
          },
        });
        if (mode !== "untracked") {
          yield* manager.manageStack({ cwd, action: "adopt", base: "main", branches });
        }
        const parent = mode === "lower" ? branches[1]! : branches[2]!;
        yield* runGit(cwd, ["checkout", parent]);
        const parentHead = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
        const savedPath = NodePath.join(cwd, ".git/t3-branch-stacks.json");
        const savedBefore = mode !== "untracked" ? NodeFS.readFileSync(savedPath, "utf8") : null;
        NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "Staged change\n");
        yield* runGit(cwd, ["add", "README.md"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "Staged and unstaged change\n");
        NodeFS.writeFileSync(NodePath.join(cwd, "new.txt"), "Untracked change\n");
        const statusBefore = (yield* runGit(cwd, ["status", "--porcelain"])).stdout;
        const indexBefore = (yield* runGit(cwd, ["diff", "--cached"])).stdout;
        const name =
          mode === "prepare"
            ? yield* manager.createFeatureBranch({
                cwd,
                expectedBranch: parent,
                settings: {
                  projectId: null,
                  modelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
                  style: DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
                },
              })
            : (yield* runStackedAction(manager, {
                cwd,
                action: "create_branch",
                expectedBranch: parent,
                ...(mode === "explicit" ? { branchName: "feature/explicit" } : {}),
              })).branch.name!;
        expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(name);
        expect((yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim()).toBe(parentHead);
        expect((yield* runGit(cwd, ["rev-parse", parent])).stdout.trim()).toBe(parentHead);
        expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout).toBe(statusBefore);
        expect((yield* runGit(cwd, ["diff", "--cached"])).stdout).toBe(indexBefore);
        if (mode === "lower" || mode === "prepare") {
          expect(NodeFS.readFileSync(savedPath, "utf8")).toBe(savedBefore);
        } else {
          const stack = yield* manager.stackStatus({ cwd });
          expect(stack.managed).toBe(true);
          expect(stack.layers.map((layer) => layer.branch)).toEqual([...branches, name]);
          expect(stack.layers.at(-1)).toMatchObject({ parent, current: true, needsRestack: false });
        }
      }),
  );

  it.effect("publishes a split lower MR and repairs the rewritten upper MR", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-split-publish-");
      yield* initRepo(cwd);
      const remote = yield* createBareRemote();
      yield* runGit(cwd, ["remote", "add", "origin", remote]);
      yield* runGit(cwd, ["push", "-u", "origin", "main"]);
      yield* runGit(cwd, ["checkout", "-b", "feature/upper"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "upper.txt"), "upper\n");
      yield* runGit(cwd, ["add", "."]);
      yield* runGit(cwd, ["commit", "-m", "Upper change"]);
      yield* runGit(cwd, ["push", "-u", "origin", "feature/upper"]);
      const original = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(cwd, ["reset", "--hard", "main"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "lower.txt"), "lower\n");
      yield* runGit(cwd, ["add", "."]);
      yield* runGit(cwd, ["commit", "-m", "Lower change"]);
      const split = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(cwd, ["cherry-pick", original]);
      const upper = {
        number: 7,
        title: "Upper",
        state: "open" as const,
        url: "https://gitlab.example/acme/app/-/merge_requests/7",
        headRefName: "feature/upper",
        baseRefName: "main",
      };
      const lowerReview = {
        number: 8,
        title: "Lower",
        state: "open" as const,
        url: "https://gitlab.example/acme/app/-/merge_requests/8",
        headRefName: "feature/implement-stacked-git-actions",
        baseRefName: "main",
      };
      const known: Record<string, ReadonlyArray<FakeChangeRequest>> = { "feature/upper": [upper] };
      const fake = createFakeSourceControlProvider({
        kind: "gitlab",
        prListByHeadSelector: known,
        onPrCreate: Effect.sync(() => {
          known[lowerReview.headRefName] = [lowerReview];
        }),
      });
      const dependencies: string[][] = [];
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...fake.service,
          changeRequestDependencies: {
            list: () => Effect.succeed([]),
            add: ({ reference, blockingReference }) =>
              Effect.sync(() => {
                dependencies.push([reference, blockingReference]);
                return { id: "1", url: blockingReference };
              }),
            remove: () => Effect.void,
          },
        },
      });
      const stack = yield* manager.manageStack({
        cwd,
        action: "adopt",
        base: "main",
        branches: ["feature/upper"],
        expectedBranch: "feature/upper",
        expectedHeadSha: (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim(),
        splitPoints: [split],
      });
      const lower = stack.layers[0]!.branch;
      const before = yield* manager.status({ cwd });
      expect(before.behindCount).toBeGreaterThan(0);
      const result = yield* runStackedAction(manager, { cwd, action: "commit_push_pr" });
      expect(result.push.status).toBe("pushed");
      expect(result.pr).toMatchObject({ status: "opened_existing", number: 7, baseBranch: lower });
      expect(created(fake.calls).map((call) => [call.headSelector, call.baseRefName])).toEqual([
        [lower, "main"],
      ]);
      expect(fake.calls.filter((call) => call.operation === "retargetChangeRequest")).toEqual([
        { operation: "retargetChangeRequest", reference: upper.url, baseBranch: lower },
      ]);
      expect(dependencies).toContainEqual([
        upper.url,
        "https://gitlab.example/acme/app/-/merge_requests/8",
      ]);
      for (const branch of [lower, "feature/upper"]) {
        expect((yield* runGit(cwd, ["rev-parse", `origin/${branch}`])).stdout).toBe(
          (yield* runGit(cwd, ["rev-parse", branch])).stdout,
        );
      }
      expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(
        "feature/upper",
      );
    }),
  );

  it.effect.each([
    "create_branch",
    "prepare",
    "commit",
    "commit-untracked",
    "commit-failure",
    "commit-untracked-failure",
  ] as const)("creates a feature branch before the first commit: %s", (mode) =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-unborn-feature-");
      yield* runGit(cwd, ["init", "--initial-branch=master"]);
      yield* runGit(cwd, ["config", "user.email", "test@example.com"]);
      yield* runGit(cwd, ["config", "user.name", "Test User"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "staged.txt"), "staged\n");
      if (!mode.includes("untracked")) yield* runGit(cwd, ["add", "staged.txt"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "untracked.txt"), "untracked\n");
      const before = (yield* runGit(cwd, ["status", "--porcelain"])).stdout;
      const originalIndex = NodeFS.existsSync(NodePath.join(cwd, ".git/index"))
        ? NodeFS.readFileSync(NodePath.join(cwd, ".git/index"))
        : undefined;
      if (mode.endsWith("failure")) {
        const hook = NodePath.join(cwd, ".git/hooks/pre-commit");
        NodeFS.writeFileSync(
          hook,
          '#!/bin/sh\nif [ "$(git log -1 --format=%s 2>/dev/null)" = "Add concern 1" ]; then exit 1; fi\n',
        );
        NodeFS.chmodSync(hook, 0o755);
      }
      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitPlan: (context) =>
            Effect.succeed({
              commits: context.changeUnitSummary.split("\n").map((line, index) => ({
                subject: `Add concern ${index + 1}`,
                body: "",
                hunkIds: [line.split("\t")[0]!],
              })),
            }),
        },
      });
      if (mode.endsWith("failure")) {
        yield* runStackedAction(manager, { cwd, action: "commit", featureBranch: true }).pipe(
          Effect.flip,
        );
        expect((yield* runGit(cwd, ["rev-parse", "--verify", "HEAD"], true)).exitCode).not.toBe(0);
        expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout).toBe(before);
        expect(NodeFS.existsSync(NodePath.join(cwd, ".git/index"))).toBe(
          originalIndex !== undefined,
        );
        if (originalIndex)
          expect(NodeFS.readFileSync(NodePath.join(cwd, ".git/index"))).toEqual(originalIndex);
        expect(NodeFS.existsSync(NodePath.join(cwd, ".git/index.lock"))).toBe(false);
        return;
      }
      const branch =
        mode === "prepare"
          ? yield* manager.createFeatureBranch({
              cwd,
              expectedBranch: "master",
              settings: {
                projectId: null,
                modelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
                style: DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
              },
            })
          : (yield* runStackedAction(manager, {
              cwd,
              action: mode === "create_branch" ? "create_branch" : "commit",
              featureBranch: true,
            })).branch.name;
      expect(branch).toBe("feature/implement-stacked-git-actions");
      expect((yield* runGit(cwd, ["symbolic-ref", "--short", "HEAD"])).stdout.trim()).toBe(branch);
      expect(NodeFS.readFileSync(NodePath.join(cwd, "staged.txt"), "utf8")).toBe("staged\n");
      expect(NodeFS.readFileSync(NodePath.join(cwd, "untracked.txt"), "utf8")).toBe("untracked\n");
      if (mode === "commit" || mode === "commit-untracked") {
        expect((yield* runGit(cwd, ["rev-list", "--count", "HEAD"])).stdout.trim()).toBe("2");
        expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout.trim()).toBe("");
      } else {
        expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout).toBe(before);
        expect((yield* runGit(cwd, ["rev-list", "--all", "--count"])).stdout.trim()).toBe("0");
      }
    }),
  );

  it.effect(
    "names split layers on save from each committed diff and repository naming policy",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("t3code-git-layer-split-");
        yield* initRepo(cwd);
        const remote = yield* createBareRemote();
        yield* runGit(cwd, ["remote", "add", "origin", remote]);
        yield* runGit(cwd, ["push", "-u", "origin", "main"]);
        yield* runGit(cwd, ["checkout", "-b", "feature/current"]);
        const points: string[] = [];
        for (const file of ["first.txt", "second.txt", "third.txt"]) {
          NodeFS.writeFileSync(NodePath.join(cwd, file), `Change ${file}\n`);
          yield* runGit(cwd, ["add", file]);
          yield* runGit(cwd, ["commit", "-m", `Add ${file}`]);
          points.push((yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim());
        }
        const configDir = NodePath.join(cwd, ".t3code");
        NodeFS.mkdirSync(configDir);
        NodeFS.writeFileSync(
          NodePath.join(configDir, "vcs.json"),
          JSON.stringify({ branchNaming: { defaultPrefix: null, preserveNamespaces: true } }),
        );
        const policy = "Name branches as jm/feature/ with a description of the layer changes.";
        NodeFS.writeFileSync(NodePath.join(configDir, "commit-message.md"), policy);
        NodeFS.writeFileSync(
          NodePath.join(cwd, "uncommitted.txt"),
          "Keep this out of naming context\n",
        );
        const generated: TextGeneration.CommitMessageGenerationInput[] = [];
        const { manager } = yield* makeManager({
          serverSettings: { sourceControlWritingStyle: { mode: "repo_conventions" } },
          textGeneration: {
            generateCommitMessage: (input) =>
              Effect.sync(() => {
                expect(input.cwd).not.toBe(cwd);
                generated.push(input);
                return { subject: "A layer", body: "", branch: "feature/jm/feature/slice" };
              }),
          },
        });
        const result = yield* manager.manageStack({
          cwd,
          action: "adopt",
          base: "main",
          branches: ["feature/current"],
          expectedBranch: "feature/current",
          expectedHeadSha: points[2]!,
          splitPoints: points.slice(0, 2),
        });
        expect(generated).toHaveLength(2);
        for (const [index, input] of generated.entries()) {
          expect(input.includeBranch).toBe(true);
          expect(input.branch).toBeNull();
          expect(input.policy?.inferRepositoryConventions).toBe(false);
          expect(input.policy?.commitInstructions).toContain(policy);
          expect(input.policy?.commitInstructions).not.toContain("Recent commit subjects");
          expect(input.stagedPatch).toContain(
            `diff --git a/${index === 0 ? "first" : "second"}.txt`,
          );
          expect(input.stagedPatch).not.toContain("third.txt");
          expect(input.stagedPatch).not.toContain("uncommitted.txt");
        }
        expect(result.layers.map((layer) => layer.branch)).toEqual([
          "jm/feature/slice",
          "jm/feature/slice-2",
          "feature/current",
        ]);
        expect((yield* runGit(cwd, ["rev-parse", "jm/feature/slice"])).stdout.trim()).toBe(
          points[0],
        );
        expect((yield* runGit(cwd, ["rev-parse", "jm/feature/slice-2"])).stdout.trim()).toBe(
          points[1],
        );
        expect((yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim()).toBe(points[2]);
        expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(
          "feature/current",
        );
        expect(NodeFS.readFileSync(NodePath.join(cwd, "uncommitted.txt"), "utf8")).toContain(
          "Keep this out",
        );
      }),
  );

  it.effect.each([
    ["commit", true],
    ["commit", false],
    ["push", true],
    ["push", false],
    ["commit_push", true],
    ["commit_push", false],
  ] as const)("main-ref action %s follows the feature-branch setting %s", ([action, enabled]) =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3-main-action-");
      yield* initRepo(cwd);
      const remote = yield* createBareRemote();
      yield* runGit(cwd, ["remote", "add", "origin", remote]);
      yield* runGit(cwd, ["push", "-u", "origin", "main"]);
      const mainBefore = (yield* runGit(cwd, ["rev-parse", "main"])).stdout.trim();
      NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "hello\nfeature change\n");
      if (action === "push") {
        yield* runGit(cwd, ["add", "README.md"]);
        yield* runGit(cwd, ["commit", "-m", "Feature change"]);
      }
      const projectId = ProjectId.make("project:main-ref-setting");
      const { manager } = yield* makeManager({
        serverSettings: {
          createFeatureBranchOnMain: !enabled,
          projectSettingsOverrides: { [projectId]: { createFeatureBranchOnMain: enabled } },
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd,
        action,
        projectId,
        ...(action !== "push" ? { commitMessage: "Feature change", splitCommits: false } : {}),
      });
      const current = (yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim();
      expect(current === "main").toBe(!enabled);
      expect(result.branch.status).toBe(enabled ? "created" : "skipped_not_requested");
      if (enabled && action !== "push")
        expect((yield* runGit(cwd, ["rev-parse", "main"])).stdout.trim()).toBe(mainBefore);
      if (action !== "commit") {
        expect(
          (yield* runGit(remote, [
            "--git-dir=.",
            "rev-parse",
            `refs/heads/${current}`,
          ])).stdout.trim(),
        ).toBe((yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim());
        if (enabled)
          expect((yield* runGit(remote, ["--git-dir=.", "rev-parse", "main"])).stdout.trim()).toBe(
            mainBefore,
          );
      }
    }),
  );

  it.effect.each(["commit", "prepare", "create_branch", "commit-detached"] as const)(
    "featureBranch honors project branch naming config: %s",
    (mode) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        if (mode === "commit-detached") yield* runGit(repoDir, ["checkout", "--detach"]);
        const configDir = NodePath.join(repoDir, ".t3code");
        NodeFS.mkdirSync(configDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(configDir, "vcs.json"),
          JSON.stringify({
            branchNaming: {
              defaultPrefix: null,
              preserveNamespaces: true,
            },
          }),
        );
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nconfigured-branch\n");

        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: (input) =>
              Effect.succeed({
                subject: "Respect project branch naming",
                body: "",
                ...(input.includeBranch
                  ? { branch: "feature/jm/bugfix/externe-budgetgrenze-abrechnungsart" }
                  : {}),
              }),
          },
        });
        const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        const branch =
          mode !== "prepare"
            ? (yield* runStackedAction(manager, {
                cwd: repoDir,
                action: mode === "commit-detached" ? "commit" : mode,
                featureBranch: true,
              })).branch.name
            : yield* manager.createFeatureBranch({
                cwd: repoDir,
                expectedBranch: "main",
                filePaths: ["README.md"],
                settings: {
                  projectId: null,
                  modelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
                  style: DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
                },
              });
        expect(branch).toBe("jm/bugfix/externe-budgetgrenze-abrechnungsart");
        if (mode !== "commit" && mode !== "commit-detached") {
          expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(headBefore);
          expect((yield* runGit(repoDir, ["diff", "--cached"])).stdout).toBe("");
          expect((yield* runGit(repoDir, ["diff", "--", "README.md"])).stdout).toContain(
            "configured-branch",
          );
        }
        expect(
          yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
            Effect.map((output) => output.stdout.trim()),
          ),
        ).toBe("jm/bugfix/externe-budgetgrenze-abrechnungsart");
      }),
  );

  it.effect("local status uses remote provider refinement only after a remote read", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      const remoteUrl = "git@code.example.com:team/repository.git";
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(repoDir, "origin", remoteUrl, remoteDir);
      const resolveCalls: string[] = [];
      const { manager } = yield* makeManager({
        resolvedSourceControlContext: {
          provider: {
            kind: SourceControlProviderKind.make("gitlab"),
            name: "Company GitLab",
            baseUrl: "https://code.example.com",
          },
          remoteName: "origin",
          remoteUrl,
        },
        sourceControlResolveCalls: resolveCalls,
      });

      const core = yield* manager.localStatus(
        { cwd: repoDir },
        { includeNumstat: false, includeBranchChanges: false },
      );
      expect(core.isRepo).toBe(true);
      expect(core.refName).toBe("main");
      expect(core.sourceControlProvider).toBeUndefined();
      expect(core.branchChanges).toBeUndefined();
      expect(resolveCalls).toEqual([]);
      const local = yield* manager.localStatus({ cwd: repoDir });
      expect(local.sourceControlProvider?.kind).toBe("unknown");
      expect(resolveCalls).toEqual([]);
      yield* manager.remoteStatus({ cwd: repoDir }, { refreshUpstream: false });
      yield* manager.invalidateLocalStatus(repoDir);
      const status = yield* manager.localStatus({ cwd: repoDir });
      expect(status.sourceControlProvider).toEqual({
        kind: SourceControlProviderKind.make("gitlab"),
        name: "Company GitLab",
        baseUrl: "https://code.example.com",
      });
      expect(resolveCalls).toContain(repoDir);
    }),
  );

  it.effect(
    "publishes local Git changes during a held PR lookup without caching its old branch",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-refresh-status-gh-gate-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "release"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "release"]);
        yield* runGit(repoDir, ["tag", "release"]);
        const oldPr = {
          number: 613,
          title: "Release PR",
          url: "https://github.com/pingdotgg/codething-mvp/pull/613",
          baseRefName: "main",
          headRefName: "release",
        };
        const newPr = { ...oldPr, number: 614, headRefName: "heads/release" };
        const providerScenario: FakeProviderScenario = {
          prListSequence: [oldPr, oldPr, newPr].map((pr) => [pr]),
        };
        const { manager } = yield* makeManager({ providerScenario });
        const context = yield* Layer.build(
          VcsStatusBroadcaster.layer.pipe(
            Layer.provide(
              GitWorkflowService.layer.pipe(
                Layer.provide(pullRequestServiceTestLayer()),
                Layer.provide(Layer.succeed(GitManager.GitManager, manager)),
                Layer.provide(
                  VcsDriverRegistry.layer.pipe(
                    Layer.provide(VcsProjectConfig.layer),
                    Layer.provide(VcsProcess.layer),
                  ),
                ),
              ),
            ),
            Layer.provide(backgroundPolicyTestLayer()),
          ),
        );
        const broadcaster = Context.get(context, VcsStatusBroadcaster.VcsStatusBroadcaster);
        const initial = yield* broadcaster.getStatus({ cwd: repoDir });
        expect(initial.refName).toBe("release");
        expect(initial.pr?.number).toBe(613);

        const subscribed = yield* Deferred.make<void>();
        const published = yield* Deferred.make<void>();
        yield* broadcaster.streamStatus({ cwd: repoDir, includeRemote: false }).pipe(
          Stream.runForEach((event) => {
            if (event._tag === "snapshot") return Deferred.succeed(subscribed, undefined);
            if (event._tag === "localUpdated" && event.local.hasWorkingTreeChanges) {
              return Deferred.succeed(published, undefined);
            }
            return Effect.void;
          }),
          Effect.forkScoped,
        );
        yield* Deferred.await(subscribed);
        const gate = {
          started: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        providerScenario.prListGate = () =>
          Deferred.succeed(gate.started, undefined).pipe(
            Effect.andThen(Deferred.await(gate.release)),
          );
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(NodePath.join(repoDir, "README.md"), "changed before refresh\n");
        const completed = yield* Deferred.make<void>();
        const refresh = yield* broadcaster
          .refreshStatus(repoDir)
          .pipe(Effect.ensuring(Deferred.succeed(completed, undefined)), Effect.forkScoped);
        yield* Deferred.await(gate.started);
        const pending = Option.getOrThrow(
          yield* Stream.runHead(broadcaster.streamStatus({ cwd: repoDir, includeRemote: false })),
        );
        expect(pending._tag).toBe("snapshot");
        if (pending._tag === "snapshot") expect(pending.local.hasWorkingTreeChanges).toBe(true);
        yield* Deferred.await(published);
        expect(yield* Deferred.isDone(completed)).toBe(false);

        yield* runGit(repoDir, ["checkout", "-b", "heads/release"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "refs/heads/heads/release"]);
        yield* Deferred.succeed(gate.release, undefined);
        const refreshed = yield* Fiber.join(refresh);
        expect(refreshed.refName).toBe("heads/release");
        expect(refreshed.hasWorkingTreeChanges).toBe(true);
        expect(refreshed.pr).toBeNull();
        const snapshot = Option.getOrThrow(
          yield* Stream.runHead(broadcaster.streamStatus({ cwd: repoDir, includeRemote: false })),
        );
        expect(snapshot._tag).toBe("snapshot");
        if (snapshot._tag === "snapshot") expect(snapshot.remote).toBeNull();

        delete providerScenario.prListGate;
        const recovered = yield* broadcaster.getStatus({ cwd: repoDir });
        expect(recovered.refName).toBe("heads/release");
        expect(recovered.pr?.number).toBe(614);
        expect((yield* broadcaster.getStatus({ cwd: repoDir })).pr?.number).toBe(614);
      }),
  );

  it.effect("status reports the listed PR whose head is the branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-valid-pr-entry"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-valid-pr-entry"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 14,
                title: "Another branch",
                url: "https://github.com/pingdotgg/codething-mvp/pull/14",
                baseRefName: "main",
                headRefName: "feature/another-branch",
              },
              {
                number: 15,
                title: "Valid PR title",
                url: "https://github.com/pingdotgg/codething-mvp/pull/15",
                baseRefName: "main",
                headRefName: "feature/status-valid-pr-entry",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr).toEqual({
        number: 15,
        title: "Valid PR title",
        url: "https://github.com/pingdotgg/codething-mvp/pull/15",
        baseRef: "main",
        headRef: "feature/status-valid-pr-entry",
        state: "open",
        updatedAt: null,
      });
    }),
  );

  it.effect("status returns an explicit non-repo result for deleted directories", () =>
    Effect.gen(function* () {
      const rootDir = yield* makeTempDir("t3code-git-manager-missing-dir-");
      const cwd = NodePath.join(rootDir, "deleted-repo");
      yield* makeDirectory(cwd);
      yield* removePath(cwd);
      const { manager } = yield* makeManager();

      const status = yield* manager.status({ cwd });

      expect(status).toEqual({
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        pr: null,
      });
    }),
  );

  it.effect("a turn-end status refresh reads the branch remote and remote URL once", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/turn-end"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/turn-end"]);
      const gitCommands: string[] = [];
      const { manager } = yield* makeManager({ gitCommands });
      const count = (cmd: string) => gitCommands.filter((args) => args === cmd).length;

      // Turn end: local status, then the PR lookup for a branch that has no PR yet.
      yield* manager.invalidateLocalStatus(repoDir);
      yield* manager.localStatus({ cwd: repoDir });
      yield* manager.invalidateRemoteStatus(repoDir);
      const remote = yield* manager.remoteStatus(
        { cwd: repoDir },
        { refreshUpstream: false, refreshMissingPullRequest: true },
      );

      expect(remote?.pr ?? null).toBeNull();
      const hostingConfigReads = (commands: ReadonlyArray<string>) =>
        commands.filter((args) => args.startsWith("config -z --get-regexp ")).length;
      expect(hostingConfigReads(gitCommands)).toBe(1);
      expect(count("config --get branch.feature/turn-end.remote")).toBe(0);
      expect(count("config -z --get-all remote.origin.url")).toBe(0);

      // The thread's PR backfill can reach the lookup before the status refresh does.
      const backfillCommands: string[] = [];
      const backfill = yield* makeManager({ gitCommands: backfillCommands });
      yield* backfill.manager.localStatus({ cwd: repoDir });
      yield* backfill.manager.branchPullRequest(
        { cwd: repoDir, branch: "feature/turn-end" },
        { confirmTerminal: false },
      );
      yield* backfill.manager.remoteStatus(
        { cwd: repoDir },
        { refreshUpstream: false, refreshMissingPullRequest: true },
      );
      expect(hostingConfigReads(backfillCommands)).toBe(1);
      expect(
        backfillCommands.filter((args) => args === "config --get branch.feature/turn-end.remote")
          .length,
      ).toBe(0);

      // A fresh identity check reads git itself, not what local status just read.
      yield* manager.invalidateLocalStatus(repoDir);
      yield* manager.localStatus({ cwd: repoDir });
      gitCommands.length = 0;
      yield* manager.branchPullRequest(
        { cwd: repoDir, branch: "feature/turn-end" },
        { freshGitState: true },
      );
      expect(count("config -z --get-all remote.origin.url")).toBe(1);
    }),
  );

  it.effect("a git read in flight during a T3 git action does not outlive it", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/racing-upstream"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/racing-upstream"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/raced-head"]);
      const pullRequest = (number: number, headRefName: string): FakeChangeRequest[] => [
        {
          number,
          title: headRefName,
          url: `https://github.com/pingdotgg/codething-mvp/pull/${number}`,
          baseRefName: "main",
          headRefName,
          state: "open",
          updatedAt: "2026-04-07T15:00:00Z",
        },
      ];
      const gate = {
        matches: (args: ReadonlyArray<string>) =>
          args[0] === "for-each-ref" && args.at(-1) === "refs/heads/feature/racing-upstream",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({
        gitSpawnGate: gate,
        providerScenario: {
          prListByHeadSelector: {
            "feature/racing-upstream": pullRequest(237, "feature/racing-upstream"),
            "feature/raced-head": pullRequest(238, "feature/raced-head"),
          },
        },
      });
      const lookup = manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/racing-upstream",
      });

      const inFlight = yield* Effect.forkChild(lookup);
      yield* Deferred.await(gate.reached);
      // A differently named upstream is the branch's base, so with no own-name ref it has no PR.
      yield* runGit(repoDir, ["branch", "--set-upstream-to=origin/feature/raced-head"]);
      yield* runGit(repoDir, ["update-ref", "-d", "refs/remotes/origin/feature/racing-upstream"]);
      yield* manager.invalidateStatus(repoDir);
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(inFlight);

      expect((yield* lookup)?.number).toBeUndefined();
    }),
  );

  it.effect("finds the pull request whose published head ref is at a commit on no branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      const base = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["checkout", "--detach"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Reviewed work"]);
      const commit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      // A tag on the same commit is not a pull request, whatever number its name holds.
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/tags/v9", "HEAD:refs/pull/42/head"]);
      const { manager, providerCalls } = yield* makeManager();
      const references = () =>
        providerCalls.flatMap((call) =>
          call.operation === "getChangeRequest" ? [call.reference] : [],
        );

      expect(yield* manager.commitPullRequest({ cwd: repoDir, commit: base })).toBeNull();
      expect(references()).toEqual([]);
      expect(yield* manager.commitPullRequest({ cwd: repoDir, commit })).not.toBeNull();
      expect(references()).toEqual(["42"]);
    }),
  );

  it.effect("a settled branch PR is rechecked only when the branch moves or every 15 minutes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/settled"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/settled"]);
      const pullRequest = (number: number, state: "open" | "merged"): FakeChangeRequest => ({
        number,
        title: "Settled",
        url: `https://github.com/pingdotgg/codething-mvp/pull/${number}`,
        baseRefName: "main",
        headRefName: "feature/settled",
        state,
        updatedAt: `2026-04-0${number}T15:00:00Z`,
      });
      const gitCommands: string[] = [];
      const { manager } = yield* makeManager({
        gitCommands,
        providerScenario: {
          prListSequence: [
            [pullRequest(1, "merged")],
            [pullRequest(1, "merged")],
            [pullRequest(1, "merged")],
          ],
          prListOtherwise: [pullRequest(2, "open")],
        },
      });
      const lookup = manager.branchPullRequest({ cwd: repoDir, branch: "feature/settled" });
      const freshLookups = () => gitCommands.filter((args) => args === "remote").length;

      expect((yield* lookup)?.state).toBe("merged");
      gitCommands.length = 0;
      expect((yield* lookup)?.state).toBe("merged");
      expect((yield* lookup)?.state).toBe("merged");
      expect(gitCommands.map((args) => args.split(" ", 1)[0]).toSorted()).toEqual([
        "config",
        "config",
        "for-each-ref",
        "for-each-ref",
      ]);
      expect(freshLookups()).toBe(0);
      gitCommands.length = 0;
      yield* manager.branchPullRequest(
        { cwd: repoDir, branch: "feature/settled" },
        { confirmTerminal: false },
      );
      expect(gitCommands).toEqual([]);

      NodeFS.writeFileSync(NodePath.join(repoDir, "settled.txt"), "new work\n");
      yield* runGit(repoDir, ["add", "settled.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "New work"]);
      gitCommands.length = 0;
      expect((yield* lookup)?.state).toBe("merged");
      expect(freshLookups()).toBe(1);
      gitCommands.length = 0;
      yield* lookup;
      expect(freshLookups()).toBe(0);

      // Remembered git state expires after 5 minutes; that rereads git without a recheck.
      yield* TestClock.adjust("10 minutes");
      gitCommands.length = 0;
      expect((yield* lookup)?.state).toBe("merged");
      expect(freshLookups()).toBe(1);

      yield* TestClock.adjust("5 minutes");
      gitCommands.length = 0;
      expect((yield* lookup)?.state).toBe("merged");
      expect(freshLookups()).toBe(2);

      // A new PR from the reused branch shows on the next host query.
      yield* TestClock.adjust("5 minutes");
      expect((yield* lookup)?.number).toBe(2);
    }),
  );

  it.effect("branch PR lookup uses a saved tracked branch without changing checkout", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/saved-branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/saved-branch"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 216,
                title: "Saved branch PR",
                url: "https://github.com/pingdotgg/t3code/pull/216",
                baseRefName: "main",
                headRefName: "feature/saved-branch",
                headSha: "a".repeat(40),
                state: "open",
                updatedAt: "2026-04-03T15:00:00Z",
              },
            ],
          ],
        },
      });

      const pullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/saved-branch",
      });

      expect(pullRequest).toMatchObject({
        number: 216,
        title: "Saved branch PR",
        url: "https://github.com/pingdotgg/t3code/pull/216",
        baseRef: "main",
        headRef: "feature/saved-branch",
        headSha: "a".repeat(40),
        state: "open",
        closedAt: null,
        mergedAt: null,
        updatedAt: "2026-04-03T15:00:00.000Z",
      });
      expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
    }),
  );

  it.effect("branch PR lookup uses the saved name after the local branch is deleted", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/deleted-local-branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/deleted-local-branch"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/deleted-local-branch"]);
      yield* runGit(repoDir, ["branch", "feature/deleted-local-branch/child"]);
      yield* runGit(repoDir, [
        "branch",
        "--set-upstream-to",
        "origin/main",
        "feature/deleted-local-branch/child",
      ]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 217,
                title: "Deleted local branch PR",
                url: "https://github.com/pingdotgg/t3code/pull/217",
                baseRefName: "main",
                headRefName: "feature/deleted-local-branch",
                state: "merged",
                updatedAt: "2026-04-04T15:00:00Z",
              },
            ],
          ],
        },
      });

      const pullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/deleted-local-branch",
      });

      expect(pullRequest).toMatchObject({
        state: "merged",
        closedAt: null,
        mergedAt: null,
        updatedAt: "2026-04-04T15:00:00.000Z",
      });
      expect(listedSelectors(providerCalls).includes("feature/deleted-local-branch")).toBe(true);
    }),
  );

  it.effect("reads a pull request again when this checkout pushed past its cached head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "team/fork", forkDir]);
      // The service's cache: a read is held until the pull request is invalidated.
      let hostHead = "";
      let held: PullRequestDetail | undefined;
      let hostReads = 0;
      const { manager } = yield* makeManager({
        pullRequests: {
          detail: () =>
            Effect.map(Clock.currentTimeMillis, (observedAt) => {
              if (held === undefined) {
                hostReads += 1;
                held = makePullRequestDetail({
                  state: "open",
                  headBranch: "feature",
                  headSha: hostHead,
                  observedAt,
                });
              }
              return held;
            }),
          invalidate: () => Effect.sync(() => void (held = undefined)),
        },
      });
      const readHead = TestClock.adjust("1 second").pipe(
        Effect.andThen(
          manager.pullRequestDetail({
            cwd: repoDir,
            reference: { projectId: ProjectId.make("project"), repository: "acme/app", number: 1 },
          }),
        ),
        Effect.map((detail) => detail.headSha),
      );
      const head = runGit(repoDir, ["rev-parse", "HEAD"]).pipe(
        Effect.map((result) => result.stdout.trim()),
      );
      const first = yield* head;
      hostHead = first;
      // A ref below the branch's name is not the branch.
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/below"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "next"]);
      expect(yield* readHead).toBe(first);
      expect(yield* readHead).toBe(first);

      yield* runGit(repoDir, ["checkout", "-b", "feature", first]);
      yield* runGit(repoDir, ["push", "team/fork", "feature"]);
      expect(yield* readHead).toBe(first);
      expect(hostReads).toBe(1);

      // The agent pushes: the host and the tracking ref move, the cache does not.
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "pushed"]);
      yield* runGit(repoDir, ["push", "team/fork", "feature"]);
      hostHead = yield* head;
      expect(yield* readHead).toBe(hostHead);
      expect(yield* readHead).toBe(hostHead);
      expect(hostReads).toBe(2);

      // Someone else's push that this checkout has not fetched is newer than its view.
      hostHead = "0123456789abcdef0123456789abcdef01234567";
      held = undefined;
      expect(yield* readHead).toBe(hostHead);
      expect(yield* readHead).toBe(hostHead);
      expect(hostReads).toBe(3);
    }),
  );

  it.effect("starts the conversation read early but answers from the read after the detail", () =>
    Effect.gen(function* () {
      let detailRead = false;
      const activityCalls: Array<"before detail" | "after detail"> = [];
      const conversation = {
        comments: [],
        commentCount: 0,
        commentsTruncated: false,
        reviewThreads: [],
        commits: [],
      };
      const { manager } = yield* makeManager({
        pullRequests: {
          detail: () =>
            Effect.sync(() => {
              detailRead = true;
              return makePullRequestDetail({ state: "merged" });
            }),
          // A read from before a detail refresh may be stale, so the answer must not wait on it.
          activity: () => {
            activityCalls.push(detailRead ? "after detail" : "before detail");
            return detailRead ? Effect.succeed(conversation) : Effect.never;
          },
        },
      });
      const read = yield* manager.pullRequestRead({
        cwd: "/unused",
        reference: { projectId: ProjectId.make("project"), repository: "acme/app", number: 1 },
        diff: undefined,
      });
      expect(read.activity).toBe(conversation);
      expect(activityCalls).toEqual(["before detail", "after detail"]);
    }),
  );

  it.effect("lets five batchable branch lookups reach the provider before any reply", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(cwd);
      yield* runGit(cwd, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);
      const branches = ["a", "b", "c", "d", "e"];
      for (const branch of branches) {
        yield* runGit(cwd, ["update-ref", `refs/remotes/origin/${branch}`, "HEAD"]);
      }
      const started = yield* Queue.unbounded<string>();
      const release = yield* Deferred.make<void>();
      const { manager } = yield* makeManager({
        providerScenario: {
          headBranchProbe: ({ headSelectors }) => ({ headSelectors, limit: 100, batches: true }),
          prListGate: (head) =>
            Queue.offer(started, head).pipe(Effect.andThen(Deferred.await(release))),
        },
      });
      const sweep = yield* Effect.forEach(
        branches,
        (branch) => manager.branchPullRequest({ cwd, branch }),
        { concurrency: "unbounded" },
      ).pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.forkChild);
      expect((yield* Queue.takeN(started, branches.length)).toSorted()).toEqual(branches);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(sweep);
    }),
  );

  function makeRepointedLookup(
    prListGate?: FakeProviderScenario["prListGate"],
    defaultBranchRead?: Deferred.Deferred<void>,
  ) {
    return Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originalRemoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/repointed-lookup"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/repointed-lookup"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:old-owner/old-repository.git",
        originalRemoteDir,
      );
      const { manager, providerCalls } = yield* makeManager({
        ...(defaultBranchRead && { defaultBranchRead }),
        providerScenario: {
          ...(prListGate && { prListGate }),
          prListSequence: [
            [
              {
                number: 219,
                title: "Old repository PR",
                url: "https://github.com/old-owner/old-repository/pull/219",
                baseRefName: "main",
                headRefName: "feature/repointed-lookup",
                state: "merged",
                updatedAt: "2026-04-06T15:00:00Z",
              },
            ],
            [],
          ],
        },
      });

      const replacementRemoteDir = yield* createBareRemote();
      const repoint = configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:new-owner/new-repository.git",
        replacementRemoteDir,
      );

      return { cwd: repoDir, branch: "feature/repointed-lookup", manager, providerCalls, repoint };
    });
  }

  it.effect("branch PR lookup does not reuse a cached PR after the remote is repointed", () =>
    Effect.gen(function* () {
      const { cwd, branch, manager, providerCalls, repoint } = yield* makeRepointedLookup();
      const lookup = manager.branchPullRequest({ cwd, branch });
      expect((yield* lookup)?.state).toBe("merged");
      yield* repoint;
      expect(yield* lookup).toBeNull();
      expect(listed(providerCalls)).toHaveLength(2);
    }),
  );

  it.effect("rejects the old PR if origin changes while waiting for a branch lookup permit", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const releaseStatus = yield* Deferred.make<void>();
      const blockers = ["a", "b", "c", "d"];
      const defaultBranchRead = yield* Deferred.make<void>();
      const { cwd, branch, manager, repoint } = yield* makeRepointedLookup(
        (head) =>
          Queue.offer(started, head).pipe(
            Effect.andThen(blockers.includes(head) ? Effect.never : Deferred.await(releaseStatus)),
          ),
        defaultBranchRead,
      );
      for (const name of blockers) {
        yield* runGit(cwd, ["update-ref", `refs/remotes/origin/${name}`, "HEAD"]);
      }
      // Discovery reuses local status's URL and waits for the pending host response.
      yield* manager.localStatus({ cwd });
      const status = yield* manager
        .remoteStatus({ cwd }, { refreshUpstream: false })
        .pipe(Effect.forkChild);
      expect(yield* Queue.take(started)).toBe(branch);

      // Let discovery finish its last Git read and join the pending status lookup.
      const lookup = yield* manager
        .branchPullRequest({ cwd, branch }, { confirmTerminal: false })
        .pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.forkChild);
      yield* Deferred.await(defaultBranchRead);
      const held = yield* Effect.forEach(
        blockers,
        (other) => manager.branchPullRequest({ cwd, branch: other }),
        { concurrency: "unbounded" },
      ).pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.forkChild);
      expect((yield* Queue.takeN(started, blockers.length)).toSorted()).toEqual(blockers);
      yield* Deferred.succeed(releaseStatus, undefined);
      expect((yield* Fiber.join(status))?.pr?.number).toBe(219);
      yield* repoint;
      // Four unbatched calls still hold all permits, including the one needed to verify origin.
      expect(lookup.pollUnsafe()).toBeUndefined();
      yield* manager.invalidateStatus(cwd);
      yield* Fiber.interrupt(held);
      expect(yield* Fiber.join(lookup)).toBeNull();
    }),
  );

  // regression: #8600 settle threads server-side
  it.effect("branch PR lookup propagates provider failures", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/lookup-failure"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/lookup-failure"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          failWith: "The host is signed out.",
        },
      });

      const error = yield* manager
        .branchPullRequest({ cwd: repoDir, branch: "feature/lookup-failure" })
        .pipe(Effect.flip);

      expect(error._tag).toBe("SourceControlProviderError");
      const refreshError = yield* manager
        .branchPullRequest({ cwd: repoDir, branch: "feature/lookup-failure" }, { refresh: true })
        .pipe(Effect.flip);
      expect(refreshError._tag).toBe("SourceControlProviderError");
      expect(listed(providerCalls)).toHaveLength(1);
      const retryError = yield* manager
        .branchPullRequest(
          { cwd: repoDir, branch: "feature/lookup-failure" },
          { refresh: true, retryFailure: true },
        )
        .pipe(Effect.flip);
      expect(retryError._tag).toBe("SourceControlProviderError");
      expect(listed(providerCalls)).toHaveLength(2);
    }),
  );

  it.effect("status finds a merged PR after its remote branch was deleted", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/merged-branch-deleted"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/merged-branch-deleted"]);

      // Deleting a merged head removes its tracking ref but leaves remote/merge config proving publication.
      yield* runGit(repoDir, ["push", "origin", "--delete", "feature/merged-branch-deleted"]);
      const configuredRemote = yield* runGit(repoDir, [
        "config",
        "--get",
        "branch.feature/merged-branch-deleted.remote",
      ]);
      const configuredMerge = yield* runGit(repoDir, [
        "config",
        "--get",
        "branch.feature/merged-branch-deleted.merge",
      ]);
      const trackingRef = yield* runGit(repoDir, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/remotes/origin/feature/merged-branch-deleted",
      ]);
      expect(configuredRemote.stdout.trim()).toBe("origin");
      expect(configuredMerge.stdout.trim()).toBe("refs/heads/feature/merged-branch-deleted");
      expect(trackingRef.stdout.trim()).toBe("");

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 215,
                title: "Merged branch was deleted",
                url: "https://github.com/pingdotgg/t3code/pull/215",
                baseRefName: "main",
                headRefName: "feature/merged-branch-deleted",
                state: "merged",
                mergedAt: "2026-04-02T15:00:00Z",
                updatedAt: "2026-04-02T15:00:00Z",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.hasUpstream).toBe(false);
      expect(status.pr).toEqual({
        number: 215,
        title: "Merged branch was deleted",
        url: "https://github.com/pingdotgg/t3code/pull/215",
        baseRef: "main",
        headRef: "feature/merged-branch-deleted",
        state: "merged",
        updatedAt: "2026-04-02T15:00:00.000Z",
      });
      expect(listed(providerCalls).length).toBeGreaterThan(0);
    }),
  );

  function squashMergeIntoRemoteMain(repoDir: string, branch: string) {
    return Effect.gen(function* () {
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", branch]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "squash.txt"), "one\ntwo\n");
      yield* runGit(repoDir, ["add", "squash.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Feature work"]);
      yield* runGit(repoDir, ["push", "-u", "origin", branch]);
      // The host squash-merges: a new commit on main with the branch's tree, not the branch's commit.
      const squash = yield* runGit(repoDir, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "origin/main",
        "-m",
        "Feature work (#217)",
      ]);
      yield* runGit(repoDir, ["push", "origin", `${squash.stdout.trim()}:refs/heads/main`]);
      return (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    });
  }

  const squashMergedPr = (branch: string, headSha: string): FakeChangeRequest => ({
    number: 217,
    title: "Feature work",
    url: "https://github.com/pingdotgg/t3code/pull/217",
    baseRefName: "main",
    headRefName: branch,
    headSha,
    state: "merged",
    mergedAt: "2026-04-02T15:00:00Z",
    updatedAt: "2026-04-02T15:00:00Z",
  });

  it.effect("status reports nothing to ship after a squash merge deleted the remote branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const branch = "feature/squash-deleted";
      const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
      yield* runGit(repoDir, ["push", "origin", "--delete", branch]);
      yield* runGit(repoDir, ["fetch", "--prune", "origin"]);

      const { manager } = yield* makeManager({
        providerScenario: { prListSequence: [[squashMergedPr(branch, headSha)]] },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr?.state).toBe("merged");
      expect(status.hasUpstream).toBe(false);
      expect({
        aheadCount: status.aheadCount,
        aheadOfDefaultCount: status.aheadOfDefaultCount,
      }).toEqual({ aheadCount: 0, aheadOfDefaultCount: 0 });
    }),
  );

  it.effect("status still reports work to ship for a commit added after a squash merge", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const branch = "feature/squash-follow-up";
      const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
      NodeFS.writeFileSync(NodePath.join(repoDir, "follow-up.txt"), "after merge\n");
      yield* runGit(repoDir, ["add", "follow-up.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Follow-up work"]);
      yield* runGit(repoDir, ["fetch", "--prune", "origin"]);

      const { manager } = yield* makeManager({
        providerScenario: { prListSequence: [[squashMergedPr(branch, headSha)]] },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr?.state).toBe("merged");
      expect(status.aheadCount).toBe(1);
      expect(status.aheadOfDefaultCount).toBe(2);
    }),
  );

  it.each([
    [
      "https://github.example.com/team/repository/pull/42?tab=files",
      "github.example.com/team/repository",
    ],
    ["https://github.example.com/team/repository/issues/42", null],
  ] as const)("reads the repository from the returned PR URL %s", (url, expected) => {
    expect(GitManager.pullRequestRepositoryKey(url)).toBe(expected);
  });

  it.effect("distinguishes Enterprise forks with the same head branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature"]);
      yield* runGit(repoDir, ["push", "-u", "fork", "feature"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.example.com:team/repository.git",
        originDir,
      );
      // Git 2.46+ treats the empty value as a reset and fetches from Alice; older Git fetches from Bob.
      yield* runGit(repoDir, [
        "config",
        "remote.fork.url",
        "git@github.example.com:bob/repository.git",
      ]);
      for (const url of [
        "",
        "git@github.example.com:alice/repository.git",
        "git@github.example.com:mirror/repository.git",
      ]) {
        yield* runGit(repoDir, ["config", "--add", "remote.fork.url", url]);
      }
      const fetchUrl = (yield* runGit(repoDir, ["remote", "get-url", "fork"])).stdout.trim();
      const output: FakeChangeRequest[] = [
        {
          number: 2,
          title: "Another fork",
          url: "https://github.example.com/team/repository/pull/2",
          baseRefName: "main",
          headRefName: "feature",
          state: "open",
          updatedAt: "2026-04-08T15:00:00Z",
          isCrossRepository: true,
          headRepositoryNameWithOwner: "bob/repository",
          headRepositoryOwnerLogin: "bob",
        },
        {
          number: 1,
          title: "This fork",
          url: "https://github.example.com/team/repository/pull/1",
          baseRefName: "main",
          headRefName: "feature",
          state: "open",
          updatedAt: "2026-04-07T15:00:00Z",
          isCrossRepository: true,
          headRepositoryNameWithOwner: "alice/repository",
          headRepositoryOwnerLogin: "alice",
        },
      ];
      const { manager } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            feature: output,
          },
        },
      });
      const expected = { number: fetchUrl.includes(":alice/") ? 1 : 2 };
      expect(yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature" })).toMatchObject({
        ...expected,
        repositoryKey: "github.example.com/team/repository",
      });
      expect(
        yield* manager.branchPullRequest(
          { cwd: repoDir, branch: "feature" },
          { freshGitState: true },
        ),
      ).toMatchObject(expected);
    }),
  );

  it.effect("matches nested-group forks", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      const branch = "feature/NestedGroups";
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", branch]);
      yield* runGit(repoDir, ["push", "-u", "fork", branch]);
      const upstream = yield* runGit(repoDir, [
        "for-each-ref",
        "--format=%(upstream:short)",
        `refs/heads/${branch}`,
      ]);
      expect(upstream.stdout.trim()).toBe(`fork/${branch}`);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@gitlab.com:Group/Upstream/Repository.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@gitlab.com:Group/Subgroup/Fork.git",
        forkDir,
      );
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          kind: "gitlab",
          headBranchProbe: null,
          prListOtherwise: [
            {
              number: 2,
              title: "Another subgroup's fork",
              url: "https://gitlab.com/Group/Upstream/Repository/-/merge_requests/2",
              baseRefName: "main",
              headRefName: branch,
              updatedAt: "2026-04-08T15:00:00Z",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "Group/Other/Fork",
              headRepositoryOwnerLogin: "Group",
            },
            {
              number: 1,
              title: "This subgroup's fork",
              url: "https://gitlab.com/Group/Upstream/Repository/-/merge_requests/1",
              baseRefName: "main",
              headRefName: branch,
              updatedAt: "2026-04-07T15:00:00Z",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "Group/Subgroup/Fork",
              headRepositoryOwnerLogin: "Group",
            },
          ],
        },
      });

      expect(yield* manager.branchPullRequest({ cwd: repoDir, branch })).toMatchObject({
        number: 1,
        repositoryKey: "gitlab.com/group/upstream/repository",
      });
      expect(listed(providerCalls).length).toBeGreaterThan(0);
      for (const call of listed(providerCalls)) {
        expect(call.headSelector.endsWith(branch)).toBe(true);
        expect(call.state).toBe("all");
      }
    }),
  );

  it.effect(
    "status ignores unrelated fork PRs when the current branch tracks the same repository",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);

        const { manager } = yield* makeManager({
          providerScenario: {
            prListSequence: [
              [
                {
                  number: 1661,
                  title: "Fork PR from main",
                  url: "https://github.com/pingdotgg/t3code/pull/1661",
                  baseRefName: "main",
                  headRefName: "main",
                  state: "open",
                  updatedAt: "2026-04-01T15:00:00Z",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "lnieuwenhuis/t3code",
                  headRepositoryOwnerLogin: "lnieuwenhuis",
                },
              ],
            ],
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.refName).toBe("main");
        expect(status.pr).toBeNull();
      }),
  );

  it.effect("status detects cross-repo PRs from the upstream remote URL owner", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      // Origin is the base repository; a lone remote would be the base itself.
      yield* runGit(repoDir, [
        "remote",
        "add",
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
      ]);
      yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork-pr.txt"), "fork pr\n");
      yield* runGit(repoDir, ["add", "fork-pr.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Fork PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
      yield* runGit(repoDir, ["checkout", "-b", "t3code/pr-488/statemachine"]);
      yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork-seed",
        "git@github.com:jasonLaster/codething-mvp.git",
        forkDir,
      );

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 488,
                title: "Rebase this PR on latest main",
                url: "https://github.com/pingdotgg/codething-mvp/pull/488",
                baseRefName: "main",
                headRefName: "statemachine",
                state: "open",
                updatedAt: "2026-03-10T07:00:00Z",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "jasonLaster/codething-mvp",
                headRepositoryOwnerLogin: "jasonLaster",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("t3code/pr-488/statemachine");
      expect(status.pr).toEqual({
        number: 488,
        title: "Rebase this PR on latest main",
        url: "https://github.com/pingdotgg/codething-mvp/pull/488",
        baseRef: "main",
        headRef: "statemachine",
        state: "open",
        updatedAt: "2026-03-10T07:00:00.000Z",
      });
      expect(providerCalls).toContainEqual({
        operation: "listChangeRequests",
        headSelector: "statemachine",
        state: "all",
        limit: 100,
      });
    }),
  );

  it.effect("status preserves a fork PR whose head is named after the default branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["push", "fork-seed", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "t3code/pr-777/main"]);
      yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/main"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork-seed",
        "git@github.com:contributor/codething-mvp.git",
        forkDir,
      );

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            "contributor:main": [
              {
                number: 777,
                title: "Fork PR from main",
                url: "https://github.com/pingdotgg/codething-mvp/pull/777",
                baseRefName: "main",
                headRefName: "main",
                state: "open",
                updatedAt: "2026-03-10T07:00:00Z",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "contributor/codething-mvp",
                headRepositoryOwnerLogin: "contributor",
              },
            ],
          },
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("t3code/pr-777/main");
      expect(status.pr).toEqual({
        number: 777,
        title: "Fork PR from main",
        url: "https://github.com/pingdotgg/codething-mvp/pull/777",
        baseRef: "main",
        headRef: "main",
        state: "open",
        updatedAt: "2026-03-10T07:00:00.000Z",
      });
      expect(providerCalls).toContainEqual({
        operation: "listChangeRequests",
        headSelector: "contributor:main",
        state: "all",
        limit: 100,
      });
    }),
  );

  it.effect("status hides merged PRs on the default branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 23,
                title: "Merged PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/23",
                baseRefName: "feature/status-default-branch-target",
                headRefName: "main",
                state: "merged",
                mergedAt: "2026-01-30T10:00:00Z",
                updatedAt: "2026-01-30T10:00:00Z",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("main");
      expect(status.pr).toBeNull();
    }),
  );

  it.effect("status does not inherit a merged PR from a feature branch's default upstream", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/from-main", "origin/main"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 54,
                title: "Reverse merge from main",
                url: "https://github.com/pingdotgg/codething-mvp/pull/54",
                baseRefName: "je-filter-list",
                headRefName: "main",
                state: "merged",
                mergedAt: "2023-09-28T03:21:10Z",
                updatedAt: "2023-09-28T03:21:10Z",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/from-main");
      expect(status.pr).toBeNull();
      expect(listed(providerCalls).length > 0).toBe(false);
    }),
  );

  it.effect("branch PR lookup in a fork checkout follows the branch's own published ref", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", forkDir]);
      yield* runGit(repoDir, [
        "remote",
        "add",
        "upstream",
        "git@github.com:pingdotgg/codething-mvp.git",
      ]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      // What a new worktree thread gets: its start point as upstream, nothing published.
      yield* runGit(repoDir, ["branch", "--track", "t3code/new-thread", "origin/main"]);
      yield* runGit(repoDir, ["branch", "--track", "feature/published", "origin/main"]);
      yield* runGit(repoDir, ["branch", "--track", "t3code/pr-300/main", "origin/main"]);
      yield* runGit(repoDir, ["branch", "--track", "feature/fork-merged", "origin/main"]);
      yield* runGit(repoDir, ["branch", "--track", "feature/fork-open", "origin/main"]);
      yield* runGit(repoDir, [
        "push",
        "origin",
        "feature/published",
        "feature/fork-merged",
        "feature/fork-open",
      ]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:contributor/codething-mvp.git",
        forkDir,
      );

      const forkPullRequest = {
        baseRefName: "main",
        isCrossRepository: true,
        headRepositoryNameWithOwner: "contributor/codething-mvp",
        headRepositoryOwnerLogin: "contributor",
      } as const;
      const { service, calls } = createFakeSourceControlProvider({
        prListByRepository: {
          "contributor/codething-mvp": [
            {
              number: 12,
              title: "Merged inside the fork",
              url: "https://github.com/contributor/codething-mvp/pull/12",
              baseRefName: "main",
              headRefName: "feature/fork-merged",
              state: "merged",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "contributor/codething-mvp",
              headRepositoryOwnerLogin: "contributor",
            },
            {
              number: 13,
              title: "Open inside the fork",
              url: "https://github.com/contributor/codething-mvp/pull/13",
              baseRefName: "main",
              headRefName: "feature/fork-open",
              state: "open",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "contributor/codething-mvp",
              headRepositoryOwnerLogin: "contributor",
            },
          ],
        },
        prListByHeadSelector: {
          "contributor:main": [
            {
              ...forkPullRequest,
              number: 300,
              title: "Fork main",
              url: "https://github.com/pingdotgg/codething-mvp/pull/300",
              headRefName: "main",
              state: "merged",
            },
          ],
          "feature/published": [
            {
              ...forkPullRequest,
              number: 224,
              title: "Fork feature",
              url: "https://github.com/pingdotgg/codething-mvp/pull/224",
              headRefName: "feature/published",
              state: "open",
            },
          ],
        },
      });
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          createsChangeRequestsIn: ({ repository }) =>
            Effect.succeed(repository === "pingdotgg/codething-mvp"),
        },
      });

      const unpublished = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "t3code/new-thread",
      });
      expect(unpublished).toBeNull();
      expect(listedSelectors(calls)).toEqual([]);

      const published = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/published",
      });
      expect(published?.number).toBe(224);

      const pullRequestWorktree = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "t3code/pr-300/main",
      });
      expect(pullRequestWorktree?.number).toBe(300);

      // Status keeps searching upstream only, so Create PR there stays available.
      expect(
        yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/fork-merged" }),
      ).toBeNull();
      // Cleanup also accepts a pull request merged inside the fork.
      const mergedInFork = yield* manager.branchPullRequest(
        { cwd: repoDir, branch: "feature/fork-merged" },
        { refresh: true, includeHeadRepository: true },
      );
      expect(mergedInFork).toMatchObject({
        number: 12,
        state: "merged",
        repositoryKey: "github.com/contributor/codething-mvp",
      });
      expect(
        yield* manager.branchPullRequest(
          { cwd: repoDir, branch: "feature/fork-open" },
          { refresh: true, includeHeadRepository: true },
        ),
      ).toBeNull();
    }),
  );

  it.effect(
    "status does not inherit a release PR from a plain git branch's non-default base upstream",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["push", "origin", "main:dev"]);
        yield* runGit(repoDir, ["fetch", "origin"]);
        yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/from-dev", "origin/dev"]);

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListByHeadSelector: {
              dev: [
                {
                  number: 49,
                  title: "Release dev to main",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/49",
                  baseRefName: "main",
                  headRefName: "dev",
                  state: "merged",
                  updatedAt: "2026-08-20T10:00:00Z",
                },
              ],
            },
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.refName).toBe("feature/from-dev");
        expect(status.pr).toBeNull();
        expect(listedSelectors(providerCalls).includes("dev")).toBe(false);
      }),
  );

  it.effect("status finds a PR pushed under the branch's own name despite a default upstream", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pushed-plain", "origin/main"]);
      yield* runGit(repoDir, ["push", "origin", "feature/pushed-plain"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            "feature/pushed-plain": [
              {
                number: 88,
                title: "Pushed without -u",
                url: "https://github.com/pingdotgg/codething-mvp/pull/88",
                baseRefName: "main",
                headRefName: "feature/pushed-plain",
                state: "open",
                updatedAt: "2026-05-01T10:00:00Z",
              },
            ],
          },
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/pushed-plain");
      expect(status.pr?.number).toBe(88);
      expect(listedSelectors(providerCalls).includes("main")).toBe(false);
    }),
  );

  it.effect("status prefers open PR when merged PR has newer updatedAt", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-open-over-merged"]);
      yield* runGit(repoDir, [
        "remote",
        "add",
        "origin",
        "https://github.com/pingdotgg/codething-mvp.git",
      ]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 45,
                title: "Merged PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/45",
                baseRefName: "main",
                headRefName: "feature/status-open-over-merged",
                state: "merged",
                mergedAt: "2026-01-31T10:00:00Z",
                updatedAt: "2026-02-01T10:00:00Z",
              },
              {
                number: 46,
                title: "Open PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/46",
                baseRefName: "main",
                headRefName: "feature/status-open-over-merged",
                state: "open",
                updatedAt: "2026-01-30T10:00:00Z",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/status-open-over-merged");
      expect(status.pr).toEqual({
        number: 46,
        title: "Open PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/46",
        baseRef: "main",
        headRef: "feature/status-open-over-merged",
        state: "open",
        updatedAt: "2026-01-30T10:00:00.000Z",
      });
    }),
  );

  it.effect("status keeps the last known PR when a later lookup fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-sticky"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-sticky"]);

      const existingPr = {
        number: 214,
        title: "Sticky PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/214",
        baseRefName: "main",
        headRefName: "feature/pr-sticky",
      };
      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [[existingPr]],
          failWith: "The host is signed out.",
          failAfterCalls: 1,
        },
      });

      const first = yield* manager.status({ cwd: repoDir });
      expect(first.pr?.number).toBe(214);

      yield* manager.invalidateStatus(repoDir);
      const second = yield* manager.status({ cwd: repoDir });
      expect(second.pr?.number).toBe(214);
    }),
  );

  it.effect("creates a commit when working tree is dirty", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nworld\n");
      let generatedPolicy: TextGeneration.CommitMessageGenerationInput["policy"] = undefined;

      const { manager } = yield* makeManager({
        serverSettings: {
          sourceControlWritingStyle: {
            mode: "custom" as const,
            customInstructions: "Use a direct tone.",
          },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedPolicy = input.policy;
            return Effect.succeed({
              subject: "feat: Generierte React-API-Verträge versionieren und CI-Updates absichern",
              body: "",
            });
          },
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        splitCommits: false,
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.commit.status).toBe("created");
      expect(result.push.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("skipped_not_requested");
      expect(generatedPolicy).toMatchObject({ commitInstructions: "Use a direct tone." });
      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("feat: Generierte React-API-Verträge versionieren und CI-Updates absichern");
      expect(result.toast).toMatchObject({
        description: "feat: Generierte React-API-Verträge versionieren und CI-Updates absic...",
        cta: {
          kind: "run_action",
          label: "Push",
          action: {
            kind: "push",
          },
        },
      });
      expect(result.toast.title).toMatch(/^Committed [0-9a-f]{7}$/);
    }),
  );

  it.effect("shows hook output lines without terminal colour codes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["config", "core.hooksPath", ".git/hooks"]);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".git/hooks"), { recursive: true });
      const hookPath = NodePath.join(repoDir, ".git/hooks/pre-commit");
      NodeFS.writeFileSync(hookPath, "#!/bin/sh\nprintf '\\033[32mLint passed\\033[0m\\n'\n");
      NodeFS.chmodSync(hookPath, 0o755);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hooked\n");
      const { manager } = yield* makeManager();
      const events: GitActionProgressEvent[] = [];

      yield* runStackedAction(
        manager,
        { cwd: repoDir, action: "commit", commitMessage: "Typed subject" },
        {
          actionId: "action-hook-colour",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      );

      expect(
        events.flatMap((event) => (event.kind === "hook_output" ? [event.text] : [])),
      ).toContain("Lint passed");
    }),
  );

  it.effect.each([undefined, "fix: preserve this message\n\nKeep this body."])(
    "adds repository commit instructions with custom message %s",
    (commitMessage) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".t3code"));
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".t3code", "commit-message.md"),
          "Prefix commits with the affected package.\n",
        );
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\npolicy\n");
        let generatedPolicy: TextGeneration.CommitMessageGenerationInput["policy"] = undefined;

        const { manager } = yield* makeManager({
          serverSettings: {
            sourceControlWritingStyle: {
              mode: "custom" as const,
              customInstructions: "Use a direct tone.",
            },
          },
          textGeneration: {
            generateCommitMessage: (input) => {
              generatedPolicy = input.policy;
              return Effect.succeed({
                subject: "Honor repository policy",
                body: "",
                branch: "feature/repository-policy",
              });
            },
          },
        });
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          splitCommits: false,
          featureBranch: true,
          ...(commitMessage ? { commitMessage } : {}),
          instructions: "Mention the migration.",
        });

        expect(result.branch.name).toBe("feature/repository-policy");
        expect((yield* runGit(repoDir, ["log", "-1", "--format=%B"])).stdout.trim()).toBe(
          commitMessage ?? "Honor repository policy",
        );
        expect(generatedPolicy).toMatchObject({
          commitInstructions:
            "Use a direct tone.\n\nMention the migration.\n\nPrefix commits with the affected package.",
        });
      }),
  );

  it.effect("keeps the indentation of a typed commit body's first line", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "indented\n");
      const { manager } = yield* makeManager();

      yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: "Fix the parser\n\n    parse(input)\n    render(output)",
        splitCommits: false,
      });

      expect((yield* runGit(repoDir, ["log", "-1", "--pretty=%B"])).stdout.trimEnd()).toBe(
        "Fix the parser\n\n    parse(input)\n    render(output)",
      );
    }),
  );

  it.effect("stages the worktree once for a typed commit message", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "typed\n");
      const gitCommands: string[] = [];
      const { manager } = yield* makeManager({ gitCommands });

      const created = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: "Typed subject\n\nTyped body",
      });

      expect(created.commit).toMatchObject({ status: "created", subject: "Typed subject" });
      expect(gitCommands.filter((args) => args.endsWith("add -A"))).toHaveLength(1);
      expect((yield* runGit(repoDir, ["log", "-1", "--pretty=%B"])).stdout.trim()).toBe(
        "Typed subject\n\nTyped body",
      );

      // Status shows the staged change, but staging the reverted worktree leaves nothing.
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "staged\n");
      yield* runGit(repoDir, ["add", "README.md"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "typed\n");
      const head = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;

      const skipped = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        commitMessage: "Nothing to commit",
      });

      expect(skipped.commit.status).toBe("skipped_no_changes");
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(head);
      expect((yield* runGit(repoDir, ["show", ":README.md"])).stdout).toBe("staged\n");

      // A generated message already checked a scratch index, so staging again stays at two.
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "generated\n");
      gitCommands.length = 0;
      const generated = yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });
      expect(generated.commit.status).toBe("created");
      expect(gitCommands.filter((args) => args.endsWith("add -A"))).toHaveLength(2);
    }),
  );

  it.effect("uses an explicit project's provider settings for generated commit text", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nproject\n");
      const projectId = ProjectId.make("project:git-action-settings");
      const disabledInstanceId = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId;
      let generatedModelSelection:
        | TextGeneration.CommitMessageGenerationInput["modelSelection"]
        | undefined;

      const { manager } = yield* makeManager({
        serverSettings: {
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [disabledInstanceId]: { enabled: false } },
            },
          },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedModelSelection = input.modelSelection;
            return Effect.succeed({ subject: "Use the project writer", body: "" });
          },
        },
      });

      yield* manager.runStackedAction({
        actionId: "test-project-action-settings",
        cwd: repoDir,
        action: "commit",
        splitCommits: false,
        projectId,
      });

      expect(generatedModelSelection?.instanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    }),
  );

  it.effect.each([undefined, ["README.md"]])(
    "a failed generation preserves staging changed while generating (paths: %s)",
    (filePaths) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nstaged\n");
        yield* runGit(repoDir, ["add", "README.md"]);
        NodeFS.appendFileSync(NodePath.join(repoDir, "README.md"), "unstaged\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "untracked\n");
        const indexBefore = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
        const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        let indexDuring: Buffer | undefined;
        let indexAfterUserStage: Buffer | undefined;
        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: () =>
              Effect.gen(function* () {
                indexDuring = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
                yield* runGit(repoDir, ["add", "untracked.txt"]).pipe(
                  Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
                  Effect.orDie,
                );
                indexAfterUserStage = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
                return yield* new TextGenerationError({
                  operation: "generateCommitMessage",
                  detail: "Provider rejected generation",
                });
              }),
          },
        });
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          splitCommits: false,
          ...(filePaths ? { filePaths } : {}),
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect(indexDuring).toEqual(indexBefore);
        expect(NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"))).toEqual(
          indexAfterUserStage,
        );
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
        expect((yield* runGit(repoDir, ["diff"])).stdout).toContain("+unstaged");
      }),
  );

  it.effect("commits only selected files when filePaths is provided", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "a.txt"), "file a\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "b.txt"), "file b\n");

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () => Effect.succeed({ subject: "Add file a", body: "" }),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        splitCommits: false,
        filePaths: ["a.txt"],
      });

      expect(result.commit.status).toBe("created");
      expect(result.commit).not.toHaveProperty("indexSyncFailed");
      expect(NodeFS.existsSync(NodePath.join(repoDir, ".git/index.lock"))).toBe(false);
      expect(result.toast.description).toBe(result.commit.subject);

      const statusStdout = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
        Effect.map((r) => r.stdout),
      );
      expect(statusStdout).toContain("b.txt");
      expect(statusStdout).not.toContain("a.txt");
    }),
  );

  it.effect.each([
    { action: "commit_push", mode: "logical" },
    { action: "commit_push_pr", mode: "logical" },
    { action: "commit_push", mode: "failed-plan" },
    { action: "commit_push_pr", mode: "failed-plan" },
    { action: "commit_push", mode: "clean" },
    { action: "commit_push", mode: "single" },
    { action: "commit_push", mode: "custom" },
    { action: "commit", mode: "logical" },
    { action: "commit", mode: "failed-plan" },
    { action: "commit", mode: "clean" },
    { action: "commit", mode: "single" },
    { action: "commit", mode: "custom" },
  ] as const)("uses logical commits by default: $action / $mode", ({ action, mode }) =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-publish-logical-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/logical"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.txt"), "alpha\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "beta.txt"), "beta\n");
      if (mode === "clean") {
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Existing changes"]);
      }
      const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
      const events: GitActionProgressEvent[] = [];
      let plans = 0;
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [],
            [
              {
                number: 77,
                title: "Add logical changes",
                url: "https://github.com/acme/repo/pull/77",
                baseRefName: "main",
                headRefName: "feature/logical",
              },
            ],
          ],
        },
        textGeneration: {
          generateCommitPlan: (context) => {
            plans++;
            expect(context.policy?.commitInstructions).toContain("Keep the migration separate.");
            const ids = context.changeUnitSummary.split("\n").map((line) => line.split("\t")[0]!);
            return Effect.succeed({
              commits: ids.slice(0, mode === "failed-plan" ? 1 : undefined).map((id, index) => ({
                subject: `Add concern ${index + 1}`,
                body: "",
                hunkIds: [id],
              })),
            });
          },
        },
      });
      const result = yield* runStackedAction(
        manager,
        {
          cwd: repoDir,
          action,
          instructions: "Keep the migration separate.",
          ...(mode === "single" ? { splitCommits: false } : {}),
          ...(mode === "custom" ? { commitMessage: "Chosen message" } : {}),
        },
        {
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      ).pipe(Effect.result);
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((event) => event.action === action)).toBe(true);
      if (mode === "failed-plan") {
        expect(Result.isFailure(result)).toBe(true);
        expect(plans).toBe(2);
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
        expect(
          (yield* runGit(
            remoteDir,
            ["--git-dir=.", "show-ref", "--verify", "refs/heads/feature/logical"],
            true,
          )).exitCode,
        ).not.toBe(0);
        expect(created(providerCalls)).toEqual([]);
      } else {
        expect(Result.isSuccess(result)).toBe(true);
        expect(plans).toBe(mode === "logical" ? 1 : 0);
        const expected =
          mode === "logical"
            ? ["Add concern 1", "Add concern 2"]
            : [
                mode === "clean"
                  ? "Existing changes"
                  : mode === "custom"
                    ? "Chosen message"
                    : "Implement stacked git actions",
              ];
        expect(
          (yield* runGit(action === "commit" ? repoDir : remoteDir, [
            ...(action === "commit" ? [] : ["--git-dir=."]),
            "log",
            "--reverse",
            "--format=%s",
            "main..refs/heads/feature/logical",
          ])).stdout
            .trim()
            .split("\n"),
        ).toEqual(expected);
        if (Result.isSuccess(result))
          expect(result.success.pr.status).toBe(
            action === "commit_push_pr" ? "created" : "skipped_not_requested",
          );
        expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
      }
    }),
  );

  it.effect("uses current-layer history to create autosquash fixups alongside new concerns", () =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      const targetSubject = "fix: Preserve request validation.";
      yield* runGit(cwd, ["commit", "--amend", "-m", targetSubject]);
      const target = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      const parent = (yield* runGit(cwd, ["rev-parse", "stack/second"])).stdout.trim();
      NodeFS.writeFileSync(NodePath.join(cwd, "followup.txt"), "follow-up change\n");
      NodeFS.writeFileSync(NodePath.join(cwd, "independent.txt"), "independent concern\n");
      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitPlan: (input) => {
            expect(input.branchHistory?.map((commit) => commit.sha)).toContain(target);
            expect(input.branchHistory?.map((commit) => commit.sha)).not.toContain(parent);
            expect(input.branchHistory?.[0]?.files.length).toBeGreaterThan(0);
            const ids = new Map(
              input.changeUnitSummary.split("\n").map((line) => {
                const [id, file] = line.split("\t");
                return [file, id];
              }),
            );
            return Effect.succeed({
              commits: [
                { subject: `fixup! ${target}`, body: "", hunkIds: [ids.get("followup.txt")!] },
                {
                  subject: "Add independent concern",
                  body: "",
                  hunkIds: [ids.get("independent.txt")!],
                },
              ],
            });
          },
        },
      });
      yield* runStackedAction(manager, { cwd, action: "commit", splitCommits: true });
      expect((yield* runGit(cwd, ["log", "-2", "--format=%s"])).stdout.trim().split("\n")).toEqual([
        "Add independent concern",
        `fixup! ${targetSubject}`,
      ]);
      expect((yield* runGit(cwd, ["rev-parse", "HEAD~2"])).stdout.trim()).toBe(target);
      yield* runGit(cwd, ["-c", "sequence.editor=true", "rebase", "-i", "--autosquash", parent]);
      expect((yield* runGit(cwd, ["rev-list", "--count", `${parent}..HEAD`])).stdout.trim()).toBe(
        "3",
      );
      expect((yield* runGit(cwd, ["show", "HEAD~1:followup.txt"])).stdout.trim()).toBe(
        "follow-up change",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("splits change units into ordered logical commits", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.ts"), "export const alpha = 1;\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.test.ts"), "test('alpha', () => {});\n");
      const betaContent = `export const beta = "${"x".repeat(2_100_000)}";\n`;
      NodeFS.writeFileSync(NodePath.join(repoDir, "beta.ts"), betaContent);
      const random = yield* SecureRandom.SecureRandom;
      const meshBytes = yield* random.randomBytes(8_100_000);
      meshBytes[0] = 0;
      NodeFS.writeFileSync(NodePath.join(repoDir, "mesh.bin"), meshBytes);
      NodeFS.writeFileSync(NodePath.join(repoDir, "mesh.pdf"), "%PDF-1.4\ntext-only header\n");
      const meshBlob = (yield* runGit(repoDir, ["hash-object", "mesh.bin"])).stdout.trim();
      yield* runGit(repoDir, ["add", "."]);
      const expectedTree = (yield* runGit(repoDir, ["write-tree"])).stdout.trim();
      const git = yield* GitVcsDriver.GitVcsDriver;
      expect(
        (yield* git.execute({
          operation: "GitManager.test.snapshotSize",
          cwd: repoDir,
          args: ["diff", "--cached", "--binary"],
          maxOutputBytes: Number.POSITIVE_INFINITY,
        })).stdout.length,
      ).toBeGreaterThan(10_000_000);
      yield* runGit(repoDir, ["reset", "--mixed", "HEAD"]);

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitPlan: (input) => {
            const binaryDetails = input.annotatedPatch
              .split(/^### /m)
              .find((unit) => unit.includes(": mesh.bin (whole file)"));
            expect(binaryDetails).toContain("[Binary payload omitted]");
            expect(binaryDetails?.length).toBeLessThan(1_000);
            expect(input.annotatedPatch).toContain("+%PDF-1.4");
            const hunkIdByPath = new Map(
              input.changeUnitSummary.split(/\r?\n/g).map((line) => {
                const [hunkId = "", path = ""] = line.split("\t");
                return [path, hunkId] as const;
              }),
            );
            return Effect.succeed({
              commits: [
                {
                  subject: "Add alpha behavior",
                  body: "",
                  hunkIds: [
                    hunkIdByPath.get("alpha.ts") ?? "",
                    hunkIdByPath.get("alpha.test.ts") ?? "",
                  ],
                },
                {
                  subject: "Add beta behavior",
                  body: "",
                  hunkIds: ["beta.ts", "mesh.bin", "mesh.pdf"].map(
                    (path) => hunkIdByPath.get(path) ?? "",
                  ),
                },
              ],
            });
          },
        },
      });

      const updates: GitWorkflowProgress[] = [];
      const ready = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      yield* manager.subscribeWorkflowProgress({ cwd: repoDir }).pipe(
        Stream.runForEach((snapshot) =>
          Effect.gen(function* () {
            if (snapshot === null) {
              yield* Deferred.succeed(ready, undefined);
              return;
            }
            updates.push(snapshot);
            if (snapshot.state === "completed") yield* Deferred.succeed(settled, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(ready);
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        splitCommits: true,
      });

      yield* Deferred.await(settled);
      const commitUpdates = updates.map((snapshot) =>
        snapshot.steps.filter((step) => step.id.startsWith("commit:")),
      );
      expect(
        commitUpdates.some(
          (steps) => steps.map((step) => step.state).join(",") === "completed,running",
        ),
      ).toBe(true);
      expect(commitUpdates.at(-1)?.map((step) => step.label)).toEqual([
        "1. Add alpha behavior",
        "2. Add beta behavior",
      ]);
      const snapshots = yield* manager
        .subscribeWorkflowProgress({ cwd: repoDir })
        .pipe(Stream.take(1), Stream.runCollect);
      expect(snapshots[0]).toMatchObject({ kind: "logical_commits", state: "completed" });
      expect(snapshots[0]?.steps.map((step) => [step.id, step.state])).toEqual(
        ["prepare", "plan", "create", "verify", "install", "commit:0", "commit:1"].map((id) => [
          id,
          "completed",
        ]),
      );
      expect(result.commit).toMatchObject({
        status: "created",
        subject: "Add beta behavior",
        commitCount: 2,
      });
      expect(result.toast).toMatchObject({
        title: "Created 2 commits",
        description: "Add alpha behavior\nAdd beta behavior",
      });
      expect(
        yield* runGit(repoDir, ["log", "-2", "--pretty=%s"]).pipe(
          Effect.map((output) => output.stdout.trim().split("\n")),
        ),
      ).toEqual(["Add beta behavior", "Add alpha behavior"]);
      expect(
        yield* runGit(repoDir, ["show", "HEAD~1", "--format=", "--name-only"]).pipe(
          Effect.map((output) => output.stdout.trim().split("\n").toSorted()),
        ),
      ).toEqual(["alpha.test.ts", "alpha.ts"]);
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD^{tree}"])).stdout.trim()).toBe(
        expectedTree,
      );
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD:mesh.bin"])).stdout.trim()).toBe(meshBlob);
      expect(NodeFS.readFileSync(NodePath.join(repoDir, "beta.ts"), "utf8")).toBe(betaContent);
      expect(
        yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "inferred",
    "tracked",
    "parent-advanced",
    "parent-rebased",
    "child-restacked",
    "base-restacked",
    "partial-base-restacked",
  ] as const)("restricts commit rewriting to the current stack layer: %s", (mode) =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      let plans = 0;
      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitPlan: (context) => {
            plans++;
            return Effect.succeed({
              commits: [
                {
                  subject: "Regroup current layer",
                  body: "",
                  hunkIds: context.changeUnitSummary
                    .split("\n")
                    .map((line) => line.split("\t")[0]!),
                },
              ],
            });
          },
        },
      });
      if (mode !== "inferred")
        yield* manager.manageStack({
          cwd,
          action: "adopt",
          base: mode.endsWith("base-restacked") ? "stack/second" : "main",
          branches: mode.endsWith("base-restacked")
            ? ["stack/feature"]
            : ["stack/first", "stack/second", "stack/feature"],
        });
      let boundary = (yield* runGit(cwd, ["rev-parse", "stack/second"])).stdout.trim();
      if (mode === "child-restacked" || mode.endsWith("base-restacked")) {
        const previous = boundary;
        yield* runGit(cwd, ["checkout", "-b", "parent-update", "stack/second"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "parent-update.txt"), "upstream change\n");
        yield* runGit(cwd, ["add", "parent-update.txt"]);
        yield* runGit(cwd, ["commit", "-m", "Update parent"]);
        yield* runGit(cwd, ["checkout", "stack/second"]);
        yield* runGit(cwd, ["merge", "--no-ff", "parent-update", "-m", "Merge parent update"]);
        boundary = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
        if (mode === "partial-base-restacked") {
          NodeFS.writeFileSync(NodePath.join(cwd, "parent-later.txt"), "later upstream change\n");
          yield* runGit(cwd, ["add", "parent-later.txt"]);
          yield* runGit(cwd, ["commit", "-m", "Advance parent again"]);
        }
        if (mode.endsWith("base-restacked")) {
          yield* runGit(cwd, ["push", "origin", "stack/second"]);
          yield* runGit(cwd, ["reset", "--hard", previous]);
        }
        yield* runGit(cwd, ["rebase", "--onto", boundary, previous, "stack/feature"]);
      }
      if (mode === "parent-advanced" || mode === "parent-rebased") {
        yield* runGit(cwd, ["checkout", "stack/second"]);
        if (mode === "parent-advanced") {
          NodeFS.writeFileSync(NodePath.join(cwd, "lower-only.txt"), "lower change\n");
          yield* runGit(cwd, ["add", "lower-only.txt"]);
          yield* runGit(cwd, ["commit", "-m", "Advance lower layer"]);
        } else yield* runGit(cwd, ["commit", "--amend", "-m", "Reword lower layer"]);
        yield* runGit(cwd, ["checkout", "stack/feature"]);
      }
      const lowerRefs = (yield* runGit(cwd, ["show-ref", "--heads", "stack/first", "stack/second"]))
        .stdout;
      const tree = (yield* runGit(cwd, ["rev-parse", "HEAD^{tree}"])).stdout;
      const candidates = yield* manager.listRewriteableCommits({ cwd });
      expect(candidates.commits.map((commit) => commit.subject)).toEqual([
        "Add feature",
        "Test feature",
      ]);
      expect(candidates.layerBase).toBe("stack/second");
      expect(
        (yield* manager.listRewriteableCommits({
          cwd,
          baseRef: candidates.commits[0]!.sha,
        })).commits.map((commit) => commit.subject),
      ).toEqual(["Test feature"]);
      yield* manager.listRewriteableCommits({ cwd, baseRef: "main" }).pipe(Effect.flip);
      const request = {
        commandId: CommandId.make("layer-rewrite"),
        threadId: ThreadId.make("thread"),
        cwd,
        expectedBranch: "stack/feature",
      };
      const run = (scope: GitStartCommitWorkflowInput["scope"]) =>
        manager.runCommitWorkflow({
          request: { ...request, scope },
          modelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
          style: DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        });
      yield* run({ type: "branch", baseRef: "main" }).pipe(Effect.flip);
      yield* run({ type: "branch_range", startCommit: boundary }).pipe(Effect.flip);
      yield* manager
        .rewriteCommitMessages({
          cwd,
          expectedHeadSha: candidates.headSha,
          commitShas: [boundary],
        })
        .pipe(Effect.flip);
      expect(plans).toBe(0);
      yield* run({ type: "branch" });
      expect(plans).toBe(1);
      expect((yield* runGit(cwd, ["log", "--format=%s", `${boundary}..HEAD`])).stdout.trim()).toBe(
        "Regroup current layer",
      );
      expect(
        (yield* runGit(cwd, ["show-ref", "--heads", "stack/first", "stack/second"])).stdout,
      ).toBe(lowerRefs);
      expect((yield* runGit(cwd, ["rev-parse", "HEAD^{tree}"])).stdout).toBe(tree);
    }),
  );

  it.effect.each([
    "all",
    "prefix",
    "last-five",
    "middle",
    "reversed",
    "outside",
    "stale",
    "merge-tail",
    "signed-tail",
  ] as const)("regroups an inclusive commit range and preserves surrounding history: %s", (mode) =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-commit-range-");
      yield* initRepo(repoDir);
      const base = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["checkout", "-b", "feature/range"]);
      const commits: string[] = [];
      for (let i = 1; i <= 7; i++) {
        NodeFS.writeFileSync(NodePath.join(repoDir, `change-${i}.txt`), `Change ${i}\n`);
        if (i === 3 && (mode === "all" || mode === "middle")) {
          const random = yield* SecureRandom.SecureRandom;
          const meshBytes = yield* random.randomBytes(8_100_000);
          meshBytes[0] = 0;
          NodeFS.writeFileSync(NodePath.join(repoDir, "mesh.bin"), meshBytes);
        }
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", `Change ${i}`]);
        commits.push((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim());
      }
      if (mode === "merge-tail") {
        yield* runGit(repoDir, ["checkout", "-b", "side", "HEAD~1"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "side.txt"), "side\n");
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Side concern"]);
        yield* runGit(repoDir, ["checkout", "feature/range"]);
        yield* runGit(repoDir, ["merge", "--no-ff", "side", "-m", "Merge side"]);
      }
      if (mode === "signed-tail") {
        const raw = (yield* runGit(repoDir, ["cat-file", "commit", "HEAD"])).stdout;
        const signed = NodeChildProcess.execFileSync(
          "git",
          ["hash-object", "-t", "commit", "-w", "--stdin"],
          {
            cwd: repoDir,
            input: raw.replace("\n\n", "\ngpgsig invalid-signature\n\n"),
            encoding: "utf8",
          },
        ).trim();
        yield* runGit(repoDir, ["update-ref", "HEAD", signed]);
      }
      const head = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const originalTree = (yield* runGit(repoDir, ["rev-parse", "HEAD^{tree}"])).stdout;
      const originalTail = (yield* runGit(repoDir, ["cat-file", "commit", head])).stdout;
      let plans = 0;
      let summary = "";
      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitPlan: (context) => {
            plans++;
            summary = context.changeUnitSummary;
            return Effect.succeed({
              commits: [
                {
                  subject: "Regroup selected changes",
                  body: "",
                  hunkIds: context.changeUnitSummary
                    .split("\n")
                    .map((line) => line.split("\t")[0]!),
                },
              ],
            });
          },
        },
      });
      const scope = {
        type: mode === "all" ? ("branch" as const) : ("branch_range" as const),
        baseRef: "main",
        ...(mode !== "all"
          ? {
              ...(mode === "prefix"
                ? {}
                : {
                    startCommit:
                      mode === "outside"
                        ? base
                        : commits[mode === "last-five" ? 2 : mode === "reversed" ? 5 : 1],
                  }),
              endCommit: commits[mode === "last-five" ? 6 : mode === "reversed" ? 1 : 5],
              expectedHeadSha: mode === "stale" ? base : head,
            }
          : {}),
      };
      if (mode === "all") {
        const listed = yield* manager.listRewriteableCommits({ cwd: repoDir, baseRef: commits[0] });
        expect(listed.commits.map((commit) => commit.sha)).toEqual(commits.slice(1));
      }
      const result = yield* manager
        .runCommitWorkflow({
          request: {
            commandId: CommandId.make("range"),
            threadId: ThreadId.make("thread"),
            cwd: repoDir,
            expectedBranch: "feature/range",
            scope,
          },
          modelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
          style: DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        })
        .pipe(Effect.result);
      if (["reversed", "outside", "stale", "merge-tail", "signed-tail"].includes(mode)) {
        expect(Result.isFailure(result)).toBe(true);
        expect(plans).toBe(0);
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
      } else {
        expect(
          Result.isSuccess(result),
          Result.isFailure(result) ? result.failure.message : undefined,
        ).toBe(true);
        const start = mode === "all" || mode === "prefix" ? 0 : mode === "last-five" ? 2 : 1;
        const end = mode === "middle" || mode === "prefix" ? 5 : 6;
        expect(
          (yield* runGit(repoDir, ["log", "--reverse", "--format=%s", "main..HEAD"])).stdout
            .trim()
            .split("\n"),
        ).toEqual([
          ...commits.slice(0, start).map((_, i) => `Change ${i + 1}`),
          "Regroup selected changes",
          ...commits.slice(end + 1).map((_, i) => `Change ${end + i + 2}`),
        ]);
        if (start > 0)
          expect(
            (yield* runGit(repoDir, [
              "rev-parse",
              `HEAD~${mode === "middle" ? 2 : 1}`,
            ])).stdout.trim(),
          ).toBe(commits[start - 1]);
        expect(summary).toContain(`change-${start + 1}.txt`);
        if (start > 0) expect(summary).not.toContain("change-1.txt");
        if (mode === "middle" || mode === "prefix") {
          expect(summary).not.toContain("change-7.txt");
          const rewrittenTail = (yield* runGit(repoDir, ["cat-file", "commit", "HEAD"])).stdout;
          expect(rewrittenTail.replace(/^parent .+$/m, "parent REWRITTEN")).toBe(
            originalTail.replace(/^parent .+$/m, "parent REWRITTEN"),
          );
        }
      }
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD^{tree}"])).stdout).toBe(originalTree);
      expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
    }),
  );

  it.effect.each([
    "working_tree",
    "nested-project",
    "staged-deletion",
    "unstaged-deletion",
    "branch",
    "detached",
    "concurrent-index",
    "concurrent-worktree",
    "invalid-plan",
    "invalid-fixup",
    "commit-failure",
    "hook-failure",
    "hook-edits",
    "hooks-disabled",
  ] as const)("T3 owns logical commit installation and recovery: %s", (mode) =>
    Effect.gen(function* () {
      const rootDir = yield* makeTempDir("t3code-controlled-commits-");
      yield* initRepo(rootDir);
      const repoDir = mode === "nested-project" ? NodePath.join(rootDir, "project") : rootDir;
      NodeFS.mkdirSync(repoDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.txt"), "alpha\n");
      if (mode !== "nested-project")
        NodeFS.writeFileSync(NodePath.join(repoDir, "beta.txt"), "beta\n");
      NodeFS.writeFileSync(NodePath.join(rootDir, "stable.txt"), "unchanged file\n");
      yield* runGit(rootDir, ["add", "."]);
      yield* runGit(repoDir, ["commit", "-m", "Prepare files"]);
      const base = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(
        repoDir,
        mode === "detached" ? ["checkout", "--detach"] : ["checkout", "-b", "feature/test"],
      );
      const deletesAlpha = mode === "staged-deletion" || mode === "unstaged-deletion";
      if (deletesAlpha) {
        NodeFS.unlinkSync(NodePath.join(repoDir, "alpha.txt"));
        if (mode === "staged-deletion") yield* runGit(repoDir, ["add", "alpha.txt"]);
      } else {
        NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.txt"), "alpha\nupdated alpha\n");
      }
      NodeFS.writeFileSync(NodePath.join(repoDir, "beta.txt"), "beta\nupdated beta\n");
      if (mode === "branch") {
        yield* runGit(repoDir, ["add", "alpha.txt", "beta.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Mixed changes"]);
      } else {
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "excluded staged change\n");
        yield* runGit(repoDir, ["add", "README.md"]);
      }
      const stableIndex = (yield* runGit(rootDir, ["ls-files", "--debug", "--", "stable.txt"]))
        .stdout;
      const originalHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const originalIndex = (yield* runGit(repoDir, ["diff", "--cached", "--binary"])).stdout;
      const unrelatedIndex = (yield* runGit(repoDir, [
        "diff",
        "--cached",
        "--binary",
        "--",
        "README.md",
      ])).stdout;
      const hook = NodePath.join(rootDir, ".git", "hooks", "pre-commit");
      NodeFS.writeFileSync(
        hook,
        [
          "#!/bin/sh",
          'echo run >> "$(git rev-parse --git-path action-hook-runs)"',
          'git diff --cached --name-only > "$(git rev-parse --git-path action-hook-files)"',
          'git ls-files --debug -- stable.txt > "$(git rev-parse --git-path action-hook-stat)"',
          ...(mode === "hook-failure" ? ["exit 1"] : []),
          ...(mode === "hook-edits" ? ["echo formatted >> alpha.txt", "git add alpha.txt"] : []),
          ...(mode === "commit-failure"
            ? [
                'rm -f "$(git rev-parse --git-path COMMIT_EDITMSG)"',
                'mkdir "$(git rev-parse --git-path COMMIT_EDITMSG)"',
              ]
            : []),
          "",
        ].join("\n"),
      );
      NodeFS.chmodSync(hook, 0o755);
      const messageHook = NodePath.join(rootDir, ".git", "hooks", "commit-msg");
      NodeFS.writeFileSync(messageHook, "#!/bin/sh\nexit 1\n");
      NodeFS.chmodSync(messageHook, 0o755);
      let plans = 0;
      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitPlan: (context) =>
            Effect.sync(() => {
              plans++;
              expect(context.cwd).not.toBe(repoDir);
              expect(NodeFS.existsSync(NodePath.join(context.cwd, ".git"))).toBe(false);
              if (deletesAlpha) {
                expect(NodeFS.existsSync(NodePath.join(repoDir, "alpha.txt"))).toBe(false);
              } else {
                expect(NodeFS.readFileSync(NodePath.join(repoDir, "alpha.txt"), "utf8")).toBe(
                  "alpha\nupdated alpha\n",
                );
              }
              if (mode === "concurrent-worktree")
                NodeFS.appendFileSync(NodePath.join(repoDir, "alpha.txt"), "concurrent edit\n");
              if (mode === "concurrent-index")
                NodeChildProcess.execFileSync("git", ["add", "alpha.txt"], { cwd: repoDir });
              const ids = context.changeUnitSummary.split("\n").map((line) => line.split("\t")[0]!);
              return {
                commits: ids.slice(0, mode === "invalid-plan" ? 1 : undefined).map((id, index) => ({
                  subject:
                    mode === "invalid-fixup" ? `fixup! ${base}` : `Update concern ${index + 1}`,
                  body: "",
                  hunkIds: [id],
                })),
              };
            }),
        },
      });
      const operation = manager
        .runCommitWorkflow({
          request: {
            commandId: CommandId.make("controlled-workflow"),
            threadId: ThreadId.make("thread"),
            cwd: repoDir,
            expectedBranch: mode === "detached" ? null : "feature/test",
            scope:
              mode === "branch"
                ? { type: "branch", baseRef: "main" }
                : {
                    type: "working_tree",
                    filePaths: ["alpha.txt", "beta.txt"].map((file) =>
                      mode === "nested-project" ? `project/${file}` : file,
                    ),
                  },
          },
          modelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
          style: DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        })
        .pipe(
          Effect.provideService(GitVcsDriver.RepositoryHooks, {
            _tag: mode === "hooks-disabled" ? "none" : "all",
          }),
        );
      if (
        mode.startsWith("concurrent") ||
        mode === "invalid-plan" ||
        mode === "invalid-fixup" ||
        mode === "commit-failure" ||
        mode === "hook-failure" ||
        mode === "hook-edits"
      ) {
        const error = yield* operation.pipe(Effect.flip);
        if (mode === "invalid-plan" || mode === "invalid-fixup") {
          expect(error.message).not.toContain("Recovery refs");
          expect(
            (yield* runGit(repoDir, ["for-each-ref", "refs/t3/commit-workflow/"])).stdout.trim(),
          ).toBe("");
        }
        if (mode === "commit-failure") {
          expect(error.message).toContain("Recovery refs:");
          const snapshot = (yield* manager
            .subscribeWorkflowProgress({ cwd: repoDir })
            .pipe(Stream.take(1), Stream.runCollect))[0];
          expect(snapshot?.state).toBe("failed");
          expect(
            snapshot?.steps
              .filter((step) => step.id.startsWith("commit:"))
              .map((step) => step.state),
          ).toEqual(["failed", "pending"]);
        }
        expect(error.message).toContain(
          mode === "invalid-plan"
            ? "omitted"
            : mode === "invalid-fixup"
              ? "Autosquash"
              : mode === "commit-failure" || mode === "hook-failure"
                ? "commit"
                : "changed",
        );
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(originalHead);
        if (mode !== "concurrent-index")
          expect((yield* runGit(repoDir, ["diff", "--cached", "--binary"])).stdout).toBe(
            originalIndex,
          );
      } else {
        const result = yield* operation;
        expect(result.summary).toContain("Update concern 1");
        expect(result.summary).toContain("Backup:");
        expect(
          (yield* runGit(repoDir, ["rev-list", "--count", `${base}..HEAD`])).stdout.trim(),
        ).toBe("2");
        expect((yield* runGit(repoDir, ["diff", "--cached", "--binary"])).stdout).toBe(
          unrelatedIndex,
        );
        const backup = result.summary.match(/Backup: (\S+)/)?.[1];
        expect(backup).toBeDefined();
        expect((yield* runGit(repoDir, ["rev-parse", backup!])).stdout.trim()).toBe(originalHead);
        if (deletesAlpha) {
          expect(NodeFS.existsSync(NodePath.join(repoDir, "alpha.txt"))).toBe(false);
          expect((yield* runGit(repoDir, ["ls-tree", "HEAD", "--", "alpha.txt"])).stdout).toBe("");
        } else {
          expect(NodeFS.readFileSync(NodePath.join(repoDir, "alpha.txt"), "utf8")).toBe(
            "alpha\nupdated alpha\n",
          );
        }
        expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe(
          mode === "detached" ? "" : "feature/test",
        );
      }
      const runsFile = NodePath.join(rootDir, ".git", "action-hook-runs");
      const hookRuns = NodeFS.existsSync(runsFile)
        ? NodeFS.readFileSync(runsFile, "utf8").trim().split("\n")
        : [];
      expect(hookRuns).toHaveLength(
        mode.startsWith("concurrent") || mode.startsWith("invalid") || mode === "hooks-disabled"
          ? 0
          : 1,
      );
      if (hookRuns.length > 0) {
        expect(
          NodeFS.readFileSync(NodePath.join(rootDir, ".git", "action-hook-stat"), "utf8"),
        ).toBe(stableIndex);
        expect(
          NodeFS.readFileSync(NodePath.join(rootDir, ".git", "action-hook-files"), "utf8")
            .trim()
            .split("\n")
            .toSorted(),
        ).toEqual(
          ["alpha.txt", "beta.txt"].map((file) =>
            mode === "nested-project" ? `project/${file}` : file,
          ),
        );
      }
      expect(plans).toBe(mode === "invalid-plan" || mode === "invalid-fixup" ? 2 : 1);
    }),
  );

  it.effect("creates a feature branch before splitting changes into logical commits", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.ts"), "export const alpha = 1;\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "beta.ts"), "export const beta = 2;\n");

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitPlan: (input) => {
            const hunkIdByPath = new Map(
              input.changeUnitSummary.split(/\r?\n/g).map((line) => {
                const [hunkId = "", path = ""] = line.split("\t");
                return [path, hunkId] as const;
              }),
            );
            return Effect.succeed({
              commits: [
                {
                  subject: "Add alpha behavior",
                  body: "",
                  hunkIds: [hunkIdByPath.get("alpha.ts") ?? ""],
                },
                {
                  subject: "Add beta behavior",
                  body: "",
                  hunkIds: [hunkIdByPath.get("beta.ts") ?? ""],
                },
              ],
            });
          },
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        splitCommits: true,
        featureBranch: true,
      });

      expect(result.branch).toEqual({
        status: "created",
        name: "feature/implement-stacked-git-actions",
      });
      expect(result.commit).toMatchObject({ status: "created", commitCount: 2 });
      expect(
        yield* runGit(repoDir, ["branch", "--show-current"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("feature/implement-stacked-git-actions");
      expect(
        yield* runGit(repoDir, ["log", "-2", "--pretty=%s"]).pipe(
          Effect.map((output) => output.stdout.trim().split("\n")),
        ),
      ).toEqual(["Add beta behavior", "Add alpha behavior"]);
    }),
  );

  it.effect("splits distant hunks in the same file into separate commits", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const filePath = NodePath.join(repoDir, "settings.ts");
      NodeFS.writeFileSync(
        filePath,
        `${Array.from(
          { length: 30 },
          (_, index) => `export const value${index + 1} = ${index + 1};`,
        ).join("\n")}\n`,
      );
      yield* runGit(repoDir, ["add", "settings.ts"]);
      yield* runGit(repoDir, ["commit", "-m", "Add settings fixture"]);

      const original = NodeFS.readFileSync(filePath, "utf8");
      NodeFS.writeFileSync(
        filePath,
        original.replace("value2 = 2", "value2 = 200").replace("value29 = 29", "value29 = 2900"),
      );

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitPlan: (input) => {
            const hunkIds = input.changeUnitSummary
              .split(/\r?\n/g)
              .map((line) => line.split("\t").at(0)?.trim() ?? "")
              .filter((hunkId) => hunkId.length > 0);
            return Effect.succeed({
              commits: [
                { subject: "Increase early setting", body: "", hunkIds: [hunkIds[0] ?? ""] },
                { subject: "Increase late setting", body: "", hunkIds: [hunkIds[1] ?? ""] },
              ],
            });
          },
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        splitCommits: true,
      });

      expect(result.commit).toMatchObject({ status: "created", commitCount: 2 });
      expect(
        yield* runGit(repoDir, ["log", "-2", "--pretty=%s"]).pipe(
          Effect.map((output) => output.stdout.trim().split("\n")),
        ),
      ).toEqual(["Increase late setting", "Increase early setting"]);
      expect(
        yield* runGit(repoDir, ["show", "HEAD~1", "--format=", "--unified=0"]).pipe(
          Effect.map((output) => output.stdout),
        ),
      ).toContain("value2 = 200");
      expect(
        yield* runGit(repoDir, ["show", "HEAD", "--format=", "--unified=0"]).pipe(
          Effect.map((output) => output.stdout),
        ),
      ).toContain("value29 = 2900");
      expect(
        yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("");
    }),
  );

  it.effect.each([false, true])(
    "corrects an omitted change unit or rejects the plan (corrected: %s)",
    (corrected) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.writeFileSync(NodePath.join(repoDir, "alpha.ts"), "export const alpha = 1;\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, "beta.ts"), "export const beta = 2;\n");
        const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
        const indexBefore = NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"));
        let attempts = 0;
        let feedback: string | undefined;
        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitPlan: (input) => {
              attempts += 1;
              feedback = input.correction?.error;
              expect(NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"))).toEqual(
                indexBefore,
              );
              return Effect.succeed({
                commits: [
                  {
                    subject: "Add behavior",
                    body: "",
                    hunkIds: corrected && attempts === 2 ? ["H001", "H002"] : ["H001"],
                  },
                ],
              });
            },
          },
        });
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          splitCommits: true,
        }).pipe(Effect.result);
        expect(attempts).toBe(2);
        expect(feedback).toContain("H002");
        expect(feedback).toContain("beta.ts");
        if (corrected) {
          expect(Result.isSuccess(result)).toBe(true);
          expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
          expect(
            (yield* runGit(repoDir, ["show", "HEAD", "--format=", "--name-only"])).stdout,
          ).toContain("beta.ts");
        } else {
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure.message).toContain("omitted 1 change unit");
            expect(result.failure.message.match(/Git manager failed/g)).toHaveLength(1);
          }
          expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
          expect(NodeFS.readFileSync(NodePath.join(repoDir, ".git/index"))).toEqual(indexBefore);
          expect(
            (yield* runGit(repoDir, [
              "for-each-ref",
              "--format=%(refname)",
              "refs/t3/commit-workflow/",
            ])).stdout.trim(),
          ).toBe("");
        }
      }),
  );

  it.effect.each([
    { detached: false, dirty: true, branchName: undefined, commitMessage: undefined },
    {
      detached: false,
      dirty: true,
      branchName: "jm/bugfix/nachweis-pflichtupload",
      commitMessage: "fix: enable required uploads",
    },
    {
      detached: false,
      dirty: true,
      branchName: "jm/bugfix/nachweis-pflichtupload",
      commitMessage: undefined,
    },
    { detached: true, dirty: true },
    { detached: true, dirty: false },
  ])(
    "creates feature branch, commits, and pushes (detached: $detached, dirty: $dirty, branch: $branchName, message: $commitMessage)",
    ({ detached, dirty, branchName, commitMessage }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        if (detached) yield* runGit(repoDir, ["checkout", "--detach"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nfeature-branch\n");
        if (!dirty) {
          yield* runGit(repoDir, ["add", "README.md"]);
          yield* runGit(repoDir, ["commit", "-m", "Existing detached feature"]);
        }
        const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        let generatedCount = 0;

        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: (input) =>
              Effect.sync(() => {
                generatedCount += 1;
                return {
                  subject: "Implement stacked git actions",
                  body: "",
                  ...(input.includeBranch
                    ? { branch: "feature/implement-stacked-git-actions" }
                    : {}),
                };
              }),
          },
        });
        const expectedBranch = branchName ?? "feature/implement-stacked-git-actions";
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push",
          featureBranch: true,
          ...(branchName ? { branchName } : {}),
          ...(commitMessage ? { commitMessage } : {}),
        });

        expect(result.branch.status).toBe("created");
        expect(result.branch.name).toBe(expectedBranch);
        expect(result.commit.status).toBe(dirty ? "created" : "skipped_no_changes");
        expect(result.push.status).toBe("pushed");
        if (dirty) {
          expect(result.toast).toMatchObject({
            description: commitMessage ?? "Implement stacked git actions",
            cta: {
              kind: "run_action",
              label: "Create PR",
              action: {
                kind: "create_pr",
              },
            },
          });
          expect(result.toast.title).toContain(` to origin/${expectedBranch}`);
        } else {
          expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(headBefore);
        }
        expect(
          yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe(expectedBranch);

        const mainSha = yield* runGit(repoDir, ["rev-parse", "main"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        const mergeBase = yield* runGit(repoDir, ["merge-base", "main", "HEAD"]).pipe(
          Effect.map((r) => r.stdout.trim()),
        );
        expect(mergeBase).toBe(mainSha);
        expect(generatedCount).toBe(branchName ? 0 : 1);
      }),
  );

  it.effect.each([
    { branchName: "main", featureBranch: true },
    { branchName: "invalid..name", featureBranch: true },
    { branchName: "jm/bugfix/upload", featureBranch: false },
  ])(
    "rejects explicit branch $branchName before committing (featureBranch: $featureBranch)",
    (input) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\npending changes\n");
        const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
        const { manager } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: "fix: enable required uploads",
          ...input,
        }).pipe(Effect.result);
        expect(Result.isFailure(result)).toBe(true);
        expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
        expect((yield* runGit(repoDir, ["diff", "--", "README.md"])).stdout).toContain(
          "pending changes",
        );
      }),
  );

  it.effect("creates an explicit branch in a clean checkout without generating text", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () => Effect.die("Unexpected text generation"),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "create_branch",
        branchName: "jm/bugfix/upload",
      });
      expect(result.branch).toEqual({ status: "created", name: "jm/bugfix/upload" });
      expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe(
        "jm/bugfix/upload",
      );
    }),
  );

  it.effect("does not create a feature branch after a branch switch moves the checkout", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(cwd);
      yield* runGit(cwd, ["switch", "-c", "terminal-work"]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Unrelated branch commit"]);
      yield* runGit(cwd, ["switch", "main"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
      const { manager } = yield* makeManager();

      const error = yield* runStackedAction(
        manager,
        { cwd, action: "commit", featureBranch: true, commitMessage: "Add local notes" },
        {
          beforeCheckout: Effect.sync(() => {
            NodeChildProcess.execFileSync("git", ["switch", "terminal-work"], {
              cwd,
              stdio: "ignore",
            });
          }),
        },
      ).pipe(Effect.flip);

      expect(error.message).toContain(`main is no longer checked out at ${cwd}`);
      expect((yield* runGit(cwd, ["branch", "--list", "feature/*"])).stdout.trim()).toBe("");
      expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout).toContain("README.md");
    }),
  );

  it.effect(
    "pushes and creates PR from a no-upstream branch when local commits are ahead of base",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream-pr"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "origin", "main"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "feature\n");

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListSequence: [
              [],
              [
                {
                  number: 77,
                  title: "Add no-upstream PR flow",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/77",
                  baseRefName: "main",
                  headRefName: "feature/no-upstream-pr",
                },
              ],
            ],
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.branch.status).toBe("skipped_not_requested");
        expect(result.commit.status).toBe("created");
        expect(result.push.status).toBe("pushed");
        expect(result.push.setUpstream).toBe(true);
        expect(result.pr.status).toBe("created");
        expect(
          yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe("origin/feature/no-upstream-pr");
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "main" && call.headSelector === "feature/no-upstream-pr",
          ),
        ).toBe(true);
      }),
  );

  it.effect(
    "allows worktree turn startup after checkout while push still excludes branch changes and cleanup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.realPath(yield* makeTempDir("t3code-git-manager-"));
        yield* initRepo(cwd);
        yield* runGit(cwd, ["remote", "add", "origin", yield* createBareRemote()]);
        yield* runGit(cwd, ["branch", "feature/implement-stacked-git-actions"]);
        yield* fs.writeFileString(NodePath.join(cwd, "feature.txt"), "feature\n");
        const gate = {
          matches: (args: ReadonlyArray<string>) => args.includes("push"),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { manager } = yield* makeManager({ gitSpawnGate: gate });
        const workflow = yield* GitWorkflowService.make.pipe(
          Effect.provideService(GitManager.GitManager, manager),
          Effect.provide(
            Layer.mergeAll(
              pullRequestServiceTestLayer(),
              VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
            ),
          ),
        );

        const events: string[] = [];
        const record = (name: string) => Effect.sync(() => void events.push(name));
        const action = yield* workflow
          .runStackedAction(
            {
              cwd,
              actionId: "publish",
              action: "commit_push",
              featureBranch: true,
              splitCommits: false,
            },
            {
              progressReporter: {
                publish: (event) =>
                  event.kind === "phase_started" && event.createdBranch
                    ? record(`${event.phase} ${event.createdBranch}`)
                    : Effect.void,
              },
              beforeCheckout: Effect.gen(function* () {
                yield* withTurnStartLease(cwd, record("start")).pipe(
                  Effect.forkChild({ startImmediately: true }),
                );
                events.push("checkout");
              }),
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(gate.reached);
        const checkout = yield* withGitCheckoutLease(cwd, record("switch")).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const later = yield* withTurnStartLease(cwd, record("later")).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const cleanup = yield* withWorkspaceLease(cwd, record("cleanup")).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const duringPush = [...events];
        yield* Deferred.succeed(gate.release, undefined);
        const result = yield* Fiber.join(action);
        expect(result.push.status).toBe("pushed");
        yield* Fiber.join(checkout);
        yield* Fiber.join(later);
        yield* Fiber.join(cleanup);
        expect(duringPush).toEqual(["checkout", `commit ${result.branch.name}`, "start"]);
        expect(events.indexOf("switch")).toBeLessThan(events.indexOf("later"));
      }),
  );

  it.effect("pushes existing commits without committing dirty worktree changes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/push-dirty"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "push-dirty.txt"), "push dirty\n");
      yield* runGit(repoDir, ["add", "push-dirty.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Push dirty branch"]);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".vercel"));
      NodeFS.writeFileSync(NodePath.join(repoDir, ".vercel", "project.json"), "{}\n");

      const { manager } = yield* makeManager();
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "push",
      });

      expect(result.commit.status).toBe("skipped_not_requested");
      expect(result.push.status).toBe("pushed");
      expect(result.pr.status).toBe("skipped_not_requested");
      expect(
        yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toContain("?? .vercel/");
      expect(
        yield* runGit(remoteDir, [
          "--git-dir=.",
          "log",
          "-1",
          "--pretty=%s",
          "feature/push-dirty",
        ]).pipe(Effect.map((output) => output.stdout.trim())),
      ).toBe("Push dirty branch");
    }),
  );

  it.effect("changes nothing when the confirmed branch is no longer checked out", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/moved"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Feature work"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "moved.txt"), "moved\n");

      const { manager } = yield* makeManager();
      for (const action of ["push", "commit_push"] as const) {
        const error = yield* runStackedAction(manager, {
          cwd: repoDir,
          action,
          expectedBranch: "main",
        }).pipe(Effect.flip);
        expect(error.message).toContain(`main is no longer checked out at ${repoDir}.`);
      }

      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("Feature work");
      expect(
        yield* runGit(remoteDir, ["--git-dir=.", "branch", "--list"]).pipe(
          Effect.map((output) => output.stdout.trim()),
        ),
      ).toBe("");

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "push",
        expectedBranch: "feature/moved",
      });
      expect(result.push.status).toBe("pushed");
    }),
  );

  it.effect("commits nothing when the checkout moves while the message is generated", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["branch", "feature/moved"]);
      const tip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      NodeFS.writeFileSync(NodePath.join(repoDir, "moved.txt"), "moved\n");

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () =>
            Effect.sync(() => {
              NodeChildProcess.execFileSync("git", ["switch", "--quiet", "feature/moved"], {
                cwd: repoDir,
              });
              return { subject: "Moved change", body: "" };
            }),
        },
      });
      const error = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
        expectedBranch: "main",
      }).pipe(Effect.flip);

      expect(error.message).toContain(`main is no longer checked out at ${repoDir}.`);
      for (const branch of ["main", "feature/moved"]) {
        expect((yield* runGit(repoDir, ["rev-parse", branch])).stdout.trim()).toBe(tip);
      }
      expect((yield* runGit(repoDir, ["diff", "--cached", "--name-only"])).stdout.trim()).toBe("");
    }),
  );

  it.effect("create_pr targets the remote default branch when it is not main", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:master"]);
      yield* runGit(repoDir, ["fetch", "origin"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "master"]);

      yield* runGit(repoDir, ["checkout", "-b", "feature/master-default"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "master-default.txt"), "master default\n");
      yield* runGit(repoDir, ["add", "master-default.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Master default"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          // Mirrors a provider that cannot report a default branch, as the Azure
          // DevOps CLI does when it cannot detect the repository.
          defaultBranch: "",
          prListSequence: [
            [],
            [
              {
                number: 505,
                title: "Master default",
                url: "https://github.com/pingdotgg/codething-mvp/pull/505",
                baseRefName: "master",
                headRefName: "feature/master-default",
              },
            ],
          ],
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "create_pr",
      });

      expect(result.pr.status).toBe("created");
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === "master" && call.headSelector === "feature/master-default",
        ),
      ).toBe(true);
    }),
  );

  it.effect(
    "commit_push_pr refuses to commit or push on the default branch when origin/HEAD is missing",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "main", "develop"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
        const readRemoteDevelop = runGit(repoDir, [
          "ls-remote",
          "origin",
          "refs/heads/develop",
        ]).pipe(Effect.map((output) => output.stdout));
        const remoteBefore = yield* readRemoteDevelop;
        const localBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
        NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

        const { manager } = yield* makeManager({
          providerScenario: { defaultBranch: "develop", prListSequence: [[], []] },
        });

        const error = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        }).pipe(Effect.flip);

        expect(yield* readRemoteDevelop).toBe(remoteBefore);
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(localBefore);
        expect(error.message).toContain("develop is the base branch");
      }),
  );

  it.effect(
    "commit_push_pr publishes a branch that tracks the default branch under its own name",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "main", "develop"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
        yield* runGit(repoDir, ["checkout", "-b", "t3code/feature", "--track", "origin/develop"]);
        const readRemoteDevelop = runGit(repoDir, [
          "ls-remote",
          "origin",
          "refs/heads/develop",
        ]).pipe(Effect.map((output) => output.stdout));
        const remoteBefore = yield* readRemoteDevelop;
        NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            defaultBranch: "develop",
            prListSequence: [
              [],
              [
                {
                  number: 506,
                  title: "Feature",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/506",
                  baseRefName: "develop",
                  headRefName: "t3code/feature",
                },
              ],
            ],
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("created");
        expect(yield* readRemoteDevelop).toBe(remoteBefore);
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "develop" && call.headSelector === "t3code/feature",
          ),
        ).toBe(true);
      }),
  );

  it.effect("returns existing PR metadata for commit/push/pr action", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/existing-pr"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/existing-pr"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 42,
                title: "Existing PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/42",
                baseRefName: "main",
                headRefName: "feature/existing-pr",
              },
            ],
          ],
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("opened_existing");
      expect(result.pr.number).toBe(42);
      expect(result.toast).toEqual({
        title: "Opened PR #42",
        description: "Existing PR",
        cta: {
          kind: "open_pr",
          label: "View PR",
          url: "https://github.com/pingdotgg/codething-mvp/pull/42",
        },
      });
      expect(providerCalls.some((call) => call.operation === "getChangeRequest")).toBe(false);
    }),
  );

  it.effect("rejects same-repo PR metadata when matching a cross-repo head context", () =>
    Effect.sync(() => {
      const headContext = {
        headBranch: "statemachine",
        headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
        headRepositoryOwnerLogin: "pingdotgg",
        isCrossRepository: true,
      };

      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 41,
            title: "Same-repo PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/41",
            baseRefName: "main",
            headRefName: "statemachine",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: false,
            headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
            headRepositoryOwnerLogin: "pingdotgg",
          },
          headContext,
        ),
      ).toBe(false);

      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 142,
            title: "Fork PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/142",
            baseRefName: "main",
            headRefName: "statemachine",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: true,
            headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
            headRepositoryOwnerLogin: "pingdotgg",
          },
          headContext,
        ),
      ).toBe(true);
    }),
  );

  it.effect("accepts fork PR metadata when origin is the fork checkout remote", () =>
    Effect.sync(() => {
      const headContext = {
        headBranch: "t3code/git-audit-stability",
        headRepositoryNameWithOwner: "justsomelegs/t3code",
        headRepositoryOwnerLogin: "justsomelegs",
        isCrossRepository: false,
      };

      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 2284,
            title: "Improve branch mismatch warnings",
            url: "https://github.com/pingdotgg/t3code/pull/2284",
            baseRefName: "main",
            headRefName: "t3code/git-audit-stability",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: true,
            headRepositoryNameWithOwner: "justsomelegs/t3code",
            headRepositoryOwnerLogin: "justsomelegs",
          },
          headContext,
        ),
      ).toBe(true);
    }),
  );

  it.effect("create_pr uses the change and writing policy without unrelated thread history", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".t3code"));
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".t3code", "change-request.md"),
        "Include a rollout section when relevant.\n",
      );
      yield* runGit(repoDir, ["checkout", "-b", "feature/thread-context"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "thread-context.txt"), "context\n");
      yield* runGit(repoDir, ["add", "thread-context.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Thread context"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      const threadId = ThreadId.make("thread:pr-thread-context");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
      const run = (ordinal: number, status: "completed" | "rolled_back") => ({
        id: RunId.make(`run:pr-thread-context:${ordinal}`),
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:pr-thread-context:${ordinal}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: createdAt,
        startedAt: createdAt,
        completedAt: createdAt,
        checkpointId: null,
        contextHandoffId: null,
      });
      const itemBase = (ordinal: number, runId: RunId) => ({
        id: TurnItemId.make(`item:pr-thread-context:${ordinal}`),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: null,
        startedAt: createdAt,
        completedAt: createdAt,
        updatedAt: createdAt,
      });
      let generatedPolicy: TextGeneration.PrContentGenerationInput["policy"];
      let generatedThreadContext: string | undefined;
      let generatedPrompt = "";
      const writer = fromRunner("test", (request) => {
        generatedPrompt = request.prompt;
        return decodeJsonReply(request, "test", '{"title":"Thread context","body":"Body"}');
      });

      const { manager } = yield* makeManager({
        serverSettings: {
          sourceControlWritingStyle: {
            mode: "custom",
            customInstructions: "Lead with user impact.",
          },
        },
        textGeneration: {
          generatePrContent: (input) => {
            generatedPolicy = input.policy;
            generatedThreadContext = input.threadContext;
            return writer.generatePrContent(input);
          },
        },
        seed: Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const completedRun = run(1, "completed");
          const abandonedRun = run(2, "rolled_back");
          yield* store.apply({
            id: EventId.make("event:pr-thread-context:thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: createdAt,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project:pr-thread-context"),
              title: "PR thread context",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: repoDir,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt,
              updatedAt: createdAt,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
          for (const payload of [completedRun, abandonedRun]) {
            yield* store.apply({
              id: EventId.make(`event:pr-thread-context:run:${payload.ordinal}`),
              type: "run.updated",
              threadId,
              runId: payload.id,
              occurredAt: createdAt,
              payload,
            });
          }
          const items = [
            {
              ...itemBase(1, completedRun.id),
              type: "user_message" as const,
              messageId: completedRun.userMessageId,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              text: "Make the PR writer see the thread",
              attachments: [],
            },
            {
              ...itemBase(3, completedRun.id),
              type: "command_execution" as const,
              input: "vp test run",
              output: `${"collecting tests\n".repeat(4_000)}Tests 12 passed`,
              exitCode: 0,
            },
            {
              ...itemBase(4, completedRun.id),
              type: "command_execution" as const,
              input: "vp lint",
              output: "2 lint errors",
              exitCode: 1,
            },
            {
              ...itemBase(6, completedRun.id),
              type: "command_execution" as const,
              input: "vp run split-tail",
              output: `😀${"b".repeat(1_999)}`,
              exitCode: 0,
            },
            {
              ...itemBase(7, completedRun.id),
              type: "command_execution" as const,
              input: "vp run whole-tail",
              output: `a😀${"c".repeat(1_998)}`,
              exitCode: 0,
            },
            {
              ...itemBase(5, abandonedRun.id),
              type: "command_execution" as const,
              input: "vp run abandoned",
              output: "abandoned output",
              exitCode: 0,
            },
          ];
          for (const payload of items) {
            yield* store.apply({
              id: EventId.make(`event:pr-thread-context:${payload.id}`),
              type: "turn-item.updated",
              threadId,
              runId: payload.runId,
              occurredAt: createdAt,
              payload,
            });
          }
        }),
      });

      yield* manager.runStackedAction({
        actionId: "test-action-id",
        cwd: repoDir,
        action: "create_pr",
        threadId,
      });

      expect(generatedPolicy).toMatchObject({
        changeRequestInstructions:
          "Lead with user impact.\n\nInclude a rollout section when relevant.",
      });
      expect(generatedPrompt).not.toContain("Command: vp test run\nExit code: 0");
      expect(generatedPrompt).not.toContain("Tests 12 passed");
      expect(generatedPrompt).not.toContain("Make the PR writer see the thread");
      expect(generatedPrompt).not.toContain("Command: vp lint\nExit code: 1");
      expect(generatedPrompt).not.toContain("2 lint errors");
      expect(generatedPrompt).not.toContain("vp run abandoned");
      expect(generatedPrompt).not.toContain("abandoned output");
      expect(generatedThreadContext).toBeUndefined();
      expect(generatedPrompt).toContain("+context");
    }),
  );

  const claudeWorkProvider: ServerProvider = {
    instanceId: ProviderInstanceId.make("claude_work"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Work account",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-27T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };

  const seedPrThread = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly worktreePath: string;
    readonly runs: ReadonlyArray<{
      readonly modelSelection: ModelSelection;
      readonly text: string;
      readonly status?: "rolled_back";
    }>;
  }) {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId } = input;
    const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
    const modelSelection = input.runs[0]!.modelSelection;
    yield* store.apply({
      id: EventId.make(`event:${threadId}:thread`),
      type: "thread.created",
      threadId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: createdAt,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:pr-thread-model"),
        title: "PR thread model",
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.worktreePath,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    for (const [index, spec] of input.runs.entries()) {
      const ordinal = index + 1;
      const runId = RunId.make(`run:${threadId}:${ordinal}`);
      const messageId = MessageId.make(`message:${threadId}:${ordinal}`);
      yield* store.apply({
        id: EventId.make(`event:${threadId}:run:${ordinal}`),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: createdAt,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: spec.modelSelection.instanceId,
          modelSelection: spec.modelSelection,
          providerThreadId: null,
          userMessageId: messageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: spec.status ?? "completed",
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: createdAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:${threadId}:item:${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: createdAt,
        payload: {
          id: TurnItemId.make(`item:${threadId}:${ordinal}`),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "completed",
          title: null,
          startedAt: createdAt,
          completedAt: createdAt,
          updatedAt: createdAt,
          type: "user_message",
          messageId,
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          text: spec.text,
          attachments: [],
        },
      });
    }
  });

  const createPrPrompt = Effect.fnUntraced(function* (
    seed: (
      worktreePath: string,
    ) => Effect.Effect<
      void,
      ProjectionStore.ProjectionStoreV2Error,
      ProjectionStore.ProjectionStoreV2
    >,
    threadId: ThreadId,
  ) {
    const repoDir = yield* makeTempDir("t3code-git-manager-");
    yield* initRepo(repoDir);
    yield* runGit(repoDir, ["checkout", "-b", "feature/thread-model"]);
    NodeFS.writeFileSync(NodePath.join(repoDir, "thread-model.txt"), "model\n");
    yield* runGit(repoDir, ["add", "thread-model.txt"]);
    yield* runGit(repoDir, ["commit", "-m", "Thread model"]);
    const remoteDir = yield* createBareRemote();
    yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    let generatedPrompt = "";
    const writer = fromRunner("test", (request) => {
      generatedPrompt = request.prompt;
      return decodeJsonReply(request, "test", '{"title":"Thread model","body":"Body"}');
    });
    const { manager } = yield* makeManager({
      serverSettings: {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.1-terra",
        },
      },
      textGeneration: { generatePrContent: writer.generatePrContent },
      providers: [claudeWorkProvider],
      seed: seed(repoDir),
    });
    yield* manager.runStackedAction({
      actionId: "test-action-id",
      cwd: repoDir,
      action: "create_pr",
      threadId,
    });
    return generatedPrompt;
  });

  it.effect("create_pr tells the writer which model and harness made the change", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:pr-thread-model");
      const instanceId = claudeWorkProvider.instanceId;
      const prompt = yield* createPrPrompt(
        (worktreePath) =>
          seedPrThread({
            threadId,
            worktreePath,
            runs: [
              {
                modelSelection: { instanceId, model: "claude-opus-5-5" },
                text: "Add the thread model file",
              },
              {
                modelSelection: { instanceId, model: "claude-haiku-5-5" },
                text: "Undo that",
                status: "rolled_back",
              },
              {
                modelSelection: {
                  instanceId: ProviderInstanceId.make("claude_removed"),
                  model: "claude-sonnet-5-5",
                },
                text: "Polish the file",
              },
            ],
          }),
        threadId,
      );

      expect(prompt).toContain("Add the thread model file");
      expect(prompt).toContain('- model "claude-opus-5-5", harness Claude\n');
      expect(prompt).toContain('- model "claude-sonnet-5-5", harness unknown\n');
      expect(prompt).not.toContain("Work account");
      expect(prompt).not.toContain("claude_removed");
      expect(prompt).not.toContain("claude-haiku-5-5");
    }),
  );

  it.effect("creates a PR against the default branch with a legacy commit base setting", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["branch", "-m", "main", "trunk"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "trunk"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/legacy-base"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "feature\n");
      yield* runGit(repoDir, ["add", "feature.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
      const commit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["config", "branch.feature/legacy-base.gh-merge-base", commit]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/legacy-base"]);
      let generatedBase = "";
      let generatedSummary = "";
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { defaultBranch: "trunk", prListSequence: [[], []] },
        textGeneration: {
          generatePrContent: (input) => {
            generatedBase = input.baseBranch;
            generatedSummary = input.commitSummary;
            return Effect.succeed({ title: "Feature PR", body: "Feature body" });
          },
        },
      });

      const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

      expect(result.pr.status).toBe("created");
      expect(generatedBase).toBe("trunk");
      expect(generatedSummary).toContain("Feature commit");
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === "trunk" && call.headSelector === "feature/legacy-base",
        ),
      ).toBe(true);
    }),
  );

  describe("createPullRequest and the repository's push hooks", () => {
    /** A feature branch with one unpushed commit, and hooks kept in the checkout as husky does. */
    const hookedRepo = Effect.fn(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["config", "core.hooksPath", ".husky"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/hooked"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
      yield* runGit(repoDir, ["add", "first.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "First commit"]);
      NodeFS.mkdirSync(NodePath.join(repoDir, ".husky"));
      const ran = NodePath.join(yield* makeTempDir("t3code-hook-ran-"), "ran");
      const writeHook = (name: string, label = name) =>
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".husky", name),
          `#!/bin/sh\necho ${label} >> '${ran}'\n`,
          { mode: 0o755 },
        );
      const hooksRun = () =>
        NodeFS.existsSync(ran) ? [...new Set(NodeFS.readFileSync(ran, "utf8").split("\n"))] : [];
      const pushed = runGit(repoDir, ["ls-remote", "origin", "refs/heads/feature/hooked"]).pipe(
        Effect.map((result) => result.stdout.trim() !== ""),
      );
      const { manager } = yield* makeManager({
        providerScenario: { prListSequence: [[], [], [], []] },
      });
      const create = (pushHooks?: { readonly approvedDigest: string | null } | "off") =>
        manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          pushHooks,
        });
      const isRefusedForHooks = Schema.is(GitManager.GitPushHooksUnapprovedError);
      /** The create that was refused for its hooks, as the caller that asks would read it. */
      const refused = (pushHooks: { readonly approvedDigest: string | null }) =>
        create(pushHooks).pipe(
          Effect.flip,
          Effect.filterOrElse(isRefusedForHooks, (error) =>
            Effect.die(new Error(`Expected a refusal for the hooks, got ${error.message}`)),
          ),
        );
      return { repoDir, writeHook, hooksRun, pushed, create, refused };
    });

    it.effect("runs them for a caller that needs no approval", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        yield* repo.create();
        expect(repo.hooksRun()).toContain("pre-push");
        expect(yield* repo.pushed).toBe(true);
      }),
    );

    it.effect("pushes nothing and runs none until they are approved", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        repo.writeHook("reference-transaction");
        const unapproved = yield* repo.refused({ approvedDigest: null });
        expect(unapproved).toMatchObject({
          _tag: "GitPushHooksUnapprovedError",
          branch: "feature/hooked",
          commands: [],
        });
        expect(unapproved.files.map((file) => NodeFS.realpathSync(file))).toEqual([
          NodePath.join(NodeFS.realpathSync(repo.repoDir), ".husky", "pre-push"),
          NodePath.join(NodeFS.realpathSync(repo.repoDir), ".husky", "reference-transaction"),
        ]);
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(false);

        // Approved as they are: both run, and the branch is pushed.
        yield* repo.create({ approvedDigest: unapproved.digest });
        expect(repo.hooksRun()).toEqual(
          expect.arrayContaining(["pre-push", "reference-transaction"]),
        );
        expect(yield* repo.pushed).toBe(true);
      }),
    );

    it.effect("an approval does not carry to hooks edited afterwards", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        const first = yield* repo.refused({ approvedDigest: null });
        repo.writeHook("pre-push", "edited");
        const second = yield* repo.refused({ approvedDigest: first.digest });
        expect(second.digest).not.toBe(first.digest);
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(false);
      }),
    );

    it.effect("pushes with hooks off when asked to", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        repo.writeHook("pre-push");
        repo.writeHook("reference-transaction");
        yield* repo.create("off");
        expect(repo.hooksRun()).toEqual([]);
        expect(yield* repo.pushed).toBe(true);
      }),
    );
  });

  it.effect(
    "createPullRequest opens a named head branch from the worktree it is checked out in",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const siblingDir = NodePath.join(yield* makeTempDir("t3code-git-manager-sibling-"), "wt");
        yield* runGit(repoDir, ["worktree", "add", "-b", "feature/sibling", siblingDir]);
        NodeFS.writeFileSync(NodePath.join(siblingDir, "first.txt"), "first\n");
        yield* runGit(siblingDir, ["add", "first.txt"]);
        yield* runGit(siblingDir, ["commit", "-m", "First commit"]);
        yield* runGit(repoDir, ["branch", "feature/idle", "feature/sibling"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/thread"]);
        const remoteHead = (branch: string) =>
          runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
            Effect.map((result) => result.stdout.split("\t")[0]),
          );
        const open = (
          { manager }: { readonly manager: GitManager.GitManager["Service"] },
          headBranch: string,
          cwd = repoDir,
        ) =>
          manager.createPullRequest({
            cwd,
            headBranch,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          });

        // A project opened through a symlink to a subdirectory is still this repository.
        NodeFS.mkdirSync(NodePath.join(repoDir, "packages", "app"), { recursive: true });
        const linkedDir = NodePath.join(yield* makeTempDir("t3code-git-manager-link-"), "app");
        NodeFS.symlinkSync(NodePath.join(repoDir, "packages", "app"), linkedDir);
        const sibling = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
        yield* open(sibling, "feature/sibling", linkedDir);
        expect(yield* remoteHead("feature/sibling")).toBe(
          (yield* runGit(siblingDir, ["rev-parse", "HEAD"])).stdout.trim(),
        );
        expect(created(sibling.providerCalls)).toMatchObject([{ headSelector: "feature/sibling" }]);

        // A branch no worktree has checked out is refused, never swapped for the caller's own.
        const refused = yield* makeManager();
        expect((yield* open(refused, "feature/idle").pipe(Effect.flip)).message).toContain(
          "feature/idle is not checked out in any worktree",
        );
        // A branch name that only prefixes another is not that branch.
        expect((yield* open(refused, "feature").pipe(Effect.flip)).message).toContain(
          "no local branch feature.",
        );
        // A worktree moved by hand leaves its old path listed; another repository there is not it.
        NodeFS.renameSync(siblingDir, `${siblingDir}-moved`);
        yield* initRepo(siblingDir);
        yield* runGit(siblingDir, ["checkout", "-b", "feature/sibling"]);
        expect((yield* open(refused, "feature/sibling").pipe(Effect.flip)).message).toContain(
          "is not a worktree of this repository now",
        );
        expect(created(refused.providerCalls)).toEqual([]);
        expect(yield* remoteHead("feature/idle")).toBe("");
        expect(yield* remoteHead("feature/thread")).toBe("");
      }),
  );

  it.effect("createPullRequest opens a pushed branch excluded from the fetch refspec", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(cwd);
      const remote = yield* createBareRemote();
      yield* runGit(cwd, ["remote", "add", "-t", "main", "origin", remote]);
      yield* runGit(cwd, ["push", "-u", "origin", "main"]);
      const branch = "feature/restricted";
      yield* runGit(cwd, ["checkout", "-b", branch]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Feature"]);
      const open = {
        number: 7,
        title: "Feature",
        url: "https://github.com/pingdotgg/codething-mvp/pull/7",
        baseRefName: "main",
        headRefName: branch,
      };
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { prListSequence: [[], [open], [open]] },
      });
      const request = {
        cwd,
        projectId: ProjectId.make("project-1"),
        baseBranch: "main",
        title: "Feature",
        body: "Body",
      };

      expect(yield* manager.createPullRequest(request)).toMatchObject({
        status: "created",
        number: 7,
      });
      expect((yield* runGit(cwd, ["status", "--porcelain=2", "--branch"])).stdout).not.toContain(
        "# branch.ab",
      );
      expect((yield* runGit(cwd, ["ls-remote", "origin", `refs/heads/${branch}`])).stdout).toBe(
        `${(yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim()}	refs/heads/${branch}
`,
      );
      expect(yield* manager.createPullRequest(request)).toMatchObject({
        status: "opened_existing",
        number: 7,
      });
      expect(created(providerCalls)).toMatchObject([{ headSelector: branch }]);
    }),
  );

  it.effect("createPullRequest requires the expected remote ref without an upstream", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(cwd);
      const fetchRemote = yield* createBareRemote();
      const pushRemote = yield* createBareRemote();
      yield* runGit(cwd, ["remote", "add", "-t", "main", "origin", fetchRemote]);
      yield* runGit(cwd, ["push", "-u", "origin", "main"]);
      yield* runGit(cwd, ["remote", "set-url", "--push", "origin", pushRemote]);
      const branch = "feature/restricted";
      const headRef = `refs/heads/${branch}`;
      yield* runGit(cwd, ["checkout", "-b", branch]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Feature"]);

      const { manager, providerCalls } = yield* makeManager();
      const open = () =>
        manager.createPullRequest({
          cwd,
          projectId: ProjectId.make("project-1"),
          baseBranch: "main",
          title: "Feature",
          body: "Body",
        });

      yield* runGit(cwd, ["push", fetchRemote, `HEAD:refs/heads/nested/${headRef}`]);
      expect(yield* open().pipe(Effect.flip)).toMatchObject({ cause: { reason: "not-pushed" } });
      const localHead = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      expect((yield* runGit(cwd, ["ls-remote", pushRemote, headRef])).stdout.trim()).toBe(
        `${localHead}\t${headRef}`,
      );

      yield* runGit(cwd, ["push", fetchRemote, `refs/heads/main:${headRef}`]);
      expect(yield* open().pipe(Effect.flip)).toMatchObject({
        cause: { reason: "unpushed-commits" },
      });
      expect(created(providerCalls)).toEqual([]);
    }),
  );

  it.effect("createPullRequest pushes the branch before opening its PR", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/unpushed"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "first.txt"), "first\n");
      yield* runGit(repoDir, ["add", "first.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "First commit"]);
      const remoteHead = (branch: string) =>
        runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
          Effect.map((result) => result.stdout.split("\t")[0]),
        );
      const localHead = () =>
        runGit(repoDir, ["rev-parse", "HEAD"]).pipe(Effect.map((result) => result.stdout.trim()));

      // A branch without an upstream is published first.
      const unpublished = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      yield* unpublished.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(created(unpublished.providerCalls)).toMatchObject([
        { headSelector: "feature/unpushed" },
      ]);

      // Commits made after publishing are pushed too.
      NodeFS.writeFileSync(NodePath.join(repoDir, "late.txt"), "late\n");
      yield* runGit(repoDir, ["add", "late.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Late commit"]);
      const ahead = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      yield* ahead.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(created(ahead.providerCalls)).toHaveLength(1);

      // A rejected push fails with git's reason and opens nothing; it never forces.
      const otherDir = yield* makeTempDir("t3code-git-manager-other-");
      yield* runGit(otherDir, ["clone", "--branch", "feature/unpushed", remoteDir, "."]);
      yield* runGit(otherDir, ["config", "user.email", "other@example.com"]);
      yield* runGit(otherDir, ["config", "user.name", "Other"]);
      NodeFS.writeFileSync(NodePath.join(otherDir, "theirs.txt"), "theirs\n");
      yield* runGit(otherDir, ["add", "theirs.txt"]);
      yield* runGit(otherDir, ["commit", "-m", "Their commit"]);
      yield* runGit(otherDir, ["push"]);
      const theirHead = yield* remoteHead("feature/unpushed");
      NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
      yield* runGit(repoDir, ["add", "mine.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "My commit"]);
      const rejected = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      const error = yield* Effect.flip(
        rejected.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        }),
      );
      expect(error.message).toContain("Could not push feature/unpushed");
      expect(error.message).toContain("Pull or rebase, then push again");
      expect(yield* remoteHead("feature/unpushed")).toBe(theirHead);
      expect(created(rejected.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["fetch", "origin"]);
      yield* runGit(repoDir, ["reset", "--hard", "origin/feature/unpushed"]);

      // A publish whose upstream cannot be recorded says so instead of claiming nothing was pushed.
      yield* runGit(repoDir, ["checkout", "-b", "feature/locked"]);
      const lockPath = NodePath.join(repoDir, ".git", "config.lock");
      NodeFS.writeFileSync(lockPath, "");
      const locked = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      // The upstream write retries on the real clock before giving up.
      const lockedError = yield* Effect.flip(
        TestClock.withLive(
          locked.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Feature",
            body: "Body",
          }),
        ),
      );
      NodeFS.rmSync(lockPath);
      expect(lockedError.message).toContain("could not record it as the branch's upstream");
      expect(yield* remoteHead("feature/locked")).toBe(yield* localHead());
      expect(created(locked.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["checkout", "feature/unpushed"]);

      const open = {
        number: 7,
        title: "Feature",
        url: "https://github.com/pingdotgg/codething-mvp/pull/7",
        baseRefName: "main",
        headRefName: "feature/unpushed",
      };
      // Pushing into an open PR returns it, and status no longer reports the pushed commit.
      NodeFS.writeFileSync(NodePath.join(repoDir, "into-open.txt"), "into open\n");
      yield* runGit(repoDir, ["add", "into-open.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Into open PR"]);
      const existing = yield* makeManager({
        providerScenario: { prListSequence: [[open], [open], [open], [open]] },
      });
      expect((yield* existing.manager.status({ cwd: repoDir })).aheadCount).toBe(1);
      const found = yield* existing.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
      });
      expect(found).toMatchObject({ status: "opened_existing", number: 7 });
      expect((yield* existing.manager.status({ cwd: repoDir })).aheadCount).toBe(0);

      // A retry after a failed draft finds the open PR and still drafts it.
      const actions: Array<PullRequestActionInput> = [];
      const retried = yield* makeManager({
        providerScenario: { prListSequence: [[open]] },
        pullRequests: {
          summary: () => Effect.succeed(makePullRequestSummary({ isDraft: false })),
          runAction: (action) => Effect.sync(() => void actions.push(action)),
        },
      });
      yield* retried.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(actions).toMatchObject([
        { repository: "pingdotgg/codething-mvp", number: 7, action: "draft" },
      ]);

      // An open PR into another base is not the one asked for: a new PR opens, the old is untouched.
      // A host without its own probe reads one PR by default, which could hide the match.
      const intoDevelop = {
        ...open,
        number: 8,
        url: "https://github.com/pingdotgg/codething-mvp/pull/8",
        baseRefName: "develop",
      };
      const otherBaseActions: Array<PullRequestActionInput> = [];
      const otherBase = yield* makeManager({
        providerScenario: { prListSequence: [[open], [open, intoDevelop]], headBranchProbe: null },
        pullRequests: {
          runAction: (action) => Effect.sync(() => void otherBaseActions.push(action)),
        },
      });
      expect(
        yield* otherBase.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          baseBranch: "develop",
          draft: true,
        }),
      ).toMatchObject({ status: "created", number: 8, baseBranch: "develop" });
      expect(created(otherBase.providerCalls)).toMatchObject([{ baseRefName: "develop" }]);
      expect(otherBase.providerCalls).toContainEqual({
        operation: "listChangeRequests",
        headSelector: "feature/unpushed",
        state: "open",
        limit: 20,
      });
      expect(otherBaseActions).toEqual([]);

      // A draft of a PR the host does not list yet is still an opened PR, with the reason.
      const unlisted = yield* makeManager({
        providerScenario: { prListSequence: [[], []], createsDraftChangeRequests: false },
      });
      const notListed = yield* unlisted.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(notListed).toMatchObject({
        status: "created",
        notDrafted: expect.stringContaining("does not list it yet"),
      });
      expect(created(unlisted.providerCalls)).toHaveLength(1);

      // A host with no draft conversion, such as Forgejo, returns the PR it opened and why it
      // is not a draft, instead of failing after the PR exists.
      const noDrafts = yield* makeManager({
        providerScenario: { prListSequence: [[], [open]], createsDraftChangeRequests: false },
        pullRequests: {
          runAction: () =>
            Effect.fail(
              new PullRequestOperationError({
                operation: "runAction",
                detail: "This host cannot draft a change request.",
              }),
            ),
        },
      });
      expect(
        yield* noDrafts.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          draft: true,
        }),
      ).toMatchObject({
        status: "created",
        number: 7,
        url: open.url,
        notDrafted: expect.stringContaining("This host cannot draft a change request."),
      });
      expect(created(noDrafts.providerCalls)).toHaveLength(1);

      // A new PR asked for as a draft is opened as one, never ready first.
      const newActions: Array<PullRequestActionInput> = [];
      const fresh = yield* makeManager({
        providerScenario: { prListSequence: [[], [open]] },
        pullRequests: {
          summary: () => Effect.succeed(makePullRequestSummary({ isDraft: false })),
          runAction: (action) => Effect.sync(() => void newActions.push(action)),
        },
      });
      yield* fresh.manager.createPullRequest({
        cwd: repoDir,
        projectId: ProjectId.make("project-1"),
        title: "Feature",
        body: "Body",
        draft: true,
      });
      expect(
        fresh.providerCalls.flatMap((call) =>
          call.operation === "createChangeRequest" ? [call.draft] : [],
        ),
      ).toEqual([true]);
      expect(newActions).toEqual([]);

      // A host failure after the push says the branch was pushed, and a retry that none was needed.
      NodeFS.writeFileSync(NodePath.join(repoDir, "limited.txt"), "limited\n");
      yield* runGit(repoDir, ["add", "limited.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Rate limited"]);
      const { service: github } = createFakeSourceControlProvider();
      const limited = yield* makeManager({
        sourceControlProvider: {
          ...github,
          listChangeRequests: (input) =>
            Effect.gen(function* () {
              expect(yield* SourceControlRateLimit.Interactive).toBe(true);
              return yield* new SourceControlProviderFailure({
                provider: github.kind,
                operation: "listChangeRequests",
                cwd: input.cwd,
                detail:
                  "GitHub API rate limit exceeded. Requests resume at 2026-11-30 18:05:00 UTC.",
              });
            }),
        },
      });
      const createLimited = Effect.flip(
        limited.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        }),
      );
      expect(yield* createLimited).toMatchObject({
        _tag: "GitPullRequestNotOpenedError",
        message:
          "Pushed feature/unpushed to origin/feature/unpushed, but could not open the pull request.",
        cause: { operation: "listChangeRequests" },
      });
      expect(yield* remoteHead("feature/unpushed")).toBe(yield* localHead());
      expect(yield* createLimited).toMatchObject({
        message: "feature/unpushed needed no push, but could not open the pull request.",
      });
    }),
  );

  it.effect(
    "createPullRequest opens a private PR from the companion and never pushes to origin",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const companionDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "sec/fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "fix.txt"), "fix\n");
        yield* runGit(repoDir, ["add", "fix.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fix"]);
        const heads = (remote: string) =>
          runGit(repoDir, ["ls-remote", "--heads", remote]).pipe(
            Effect.map((result) =>
              result.stdout
                .split("\n")
                .flatMap((line) => (line ? [line.split("\t")[1]] : []))
                .toSorted(),
            ),
          );
        const createPrivate = (manager: GitManager.GitManager["Service"]) =>
          manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Fix",
            body: "Body",
            private: true,
          });

        // A host without private pull requests refuses before anything is pushed.
        const unsupported = yield* makeManager({ providerScenario: { prListSequence: [[]] } });
        const refused = yield* Effect.flip(createPrivate(unsupported.manager));
        expect(refused.message).toContain("has no private pull requests");
        expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
        expect(created(unsupported.providerCalls)).toEqual([]);

        const privateRemote = { url: companionDir, repository: "pingdotgg/codething-mvp.private" };
        const open = {
          number: 9,
          title: "Fix",
          url: "https://source.tanstack.com/@pingdotgg/codething-mvp/pull/9",
          baseRefName: "main",
          headRefName: "sec/fix",
          headRepositoryNameWithOwner: privateRemote.repository,
        };
        const supported = yield* makeManager({
          providerScenario: { privateRemote, prListSequence: [[], [open]] },
        });
        expect(yield* createPrivate(supported.manager)).toMatchObject({
          status: "created",
          number: 9,
        });
        expect(yield* heads(companionDir)).toEqual(["refs/heads/sec/fix"]);
        expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
        // The branch tracks the companion, which is how status finds its pull request.
        expect(
          (yield* runGit(repoDir, [
            "rev-parse",
            "--abbrev-ref",
            "sec/fix@{upstream}",
          ])).stdout.trim(),
        ).toBe("pingdotgg/sec/fix");
        expect(
          (yield* runGit(repoDir, ["config", "--get", "branch.sec/fix.pushRemote"])).stdout.trim(),
        ).toBe("pingdotgg");
        expect(
          supported.providerCalls.flatMap((call) =>
            call.operation === "createChangeRequest" ? [call] : [],
          ),
        ).toMatchObject([{ baseRefName: "main", headSelector: "sec/fix", private: true }]);

        // Later commits follow the recorded push remote.
        NodeFS.writeFileSync(NodePath.join(repoDir, "late.txt"), "late\n");
        yield* runGit(repoDir, ["add", "late.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Late"]);
        const again = yield* makeManager({
          providerScenario: { privateRemote, prListSequence: [[open]] },
        });
        expect(yield* createPrivate(again.manager)).toMatchObject({
          status: "opened_existing",
          number: 9,
        });
        const localHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        expect(
          (yield* runGit(repoDir, ["ls-remote", companionDir, "refs/heads/sec/fix"])).stdout,
        ).toContain(localHead);
        expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
        expect(created(again.providerCalls)).toEqual([]);

        // A lookup answered before the create must not hide the pull request the create returns.
        yield* runGit(repoDir, ["checkout", "-b", "sec/two", "main"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "two.txt"), "two\n");
        yield* runGit(repoDir, ["add", "two.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Two"]);
        const two = { ...open, number: 10, headRefName: "sec/two" };
        const warmed = yield* makeManager({
          providerScenario: { privateRemote, prListByHeadSelector: { "sec/two": [two] } },
        });
        const lookup = warmed.manager.branchPullRequest({ cwd: repoDir, branch: "sec/two" });
        expect(yield* lookup).toBeNull();
        expect(yield* createPrivate(warmed.manager)).toMatchObject({ status: "opened_existing" });
        expect(yield* lookup).toMatchObject({ number: 10 });
        yield* runGit(repoDir, ["checkout", "sec/fix"]);

        // So does a create that forgets to ask for private: it never publishes the branch.
        NodeFS.writeFileSync(NodePath.join(repoDir, "later.txt"), "later\n");
        yield* runGit(repoDir, ["add", "later.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Later"]);
        const forgetful = yield* makeManager({
          providerScenario: { privateRemote, prListOtherwise: [open] },
        });
        yield* Effect.exit(
          forgetful.manager.createPullRequest({
            cwd: repoDir,
            projectId: ProjectId.make("project-1"),
            title: "Fix",
            body: "Body",
          }),
        );
        expect(yield* heads("origin")).toEqual(["refs/heads/main"]);
      }),
  );

  it.effect("createPullRequest pushes to the push remote and never to the base branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      const readOrigin = (branch: string) =>
        runGit(repoDir, ["ls-remote", "origin", `refs/heads/${branch}`]).pipe(
          Effect.map((result) => result.stdout),
        );
      const commit = (file: string) =>
        Effect.gen(function* () {
          NodeFS.writeFileSync(NodePath.join(repoDir, file), `${file}\n`);
          yield* runGit(repoDir, ["add", file]);
          yield* runGit(repoDir, ["commit", "-m", file]);
        });
      const createPr = (manager: GitManager.GitManager["Service"]) =>
        manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
        });

      // Commits on the base branch are never pushed to it.
      yield* commit("on-main.txt");
      const originMain = yield* readOrigin("main");
      const onBase = yield* makeManager({ providerScenario: { prListSequence: [[]] } });
      const error = yield* Effect.flip(createPr(onBase.manager));
      expect(error.message).toContain("main is the base branch");
      expect(yield* readOrigin("main")).toBe(originMain);
      expect(created(onBase.providerCalls)).toEqual([]);
      yield* runGit(repoDir, ["reset", "--hard", "origin/main"]);

      // A push to a separate push remote leaves the upstream behind, and still opens the PR.
      yield* runGit(repoDir, ["checkout", "-b", "topic"]);
      yield* commit("topic.txt");
      yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
      yield* commit("late.txt");
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:octocat/codething-mvp.git",
        forkDir,
      );
      yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);
      const viaFork = yield* makeManager();
      const result = yield* createPr(viaFork.manager);
      expect(result.status).toBe("created");
      expect(
        yield* runGit(forkDir, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
      ).toMatchObject({ stdout: "late.txt\n" });
      expect(created(viaFork.providerCalls)).toEqual([
        { baseRefName: "main", headSelector: "octocat:topic" },
      ]);
    }),
  );
  it.effect(
    "applies native creation rules to each layer without replaying them on existing MRs",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("t3code-mr-creation-rules-");
        yield* initRepo(cwd);
        const remote = yield* createBareRemote();
        yield* runGit(cwd, ["remote", "add", "origin", remote]);
        yield* runGit(cwd, ["push", "-u", "origin", "main"]);
        const branches = ["feature/first", "feature/second", "feature/third"];
        for (const [index, branch] of branches.entries()) {
          yield* runGit(cwd, ["checkout", "-b", branch]);
          NodeFS.writeFileSync(NodePath.join(cwd, `layer-${index}.txt`), `${branch}\n`);
          yield* runGit(cwd, ["add", "."]);
          yield* runGit(cwd, [
            "commit",
            "-m",
            ["feat: Add behavior", "fix: Correct behavior", "docs: Explain behavior"][index]!,
          ]);
          yield* runGit(cwd, ["push", "-u", "origin", branch]);
        }
        NodeFS.mkdirSync(NodePath.join(cwd, ".t3code"));
        NodeFS.appendFileSync(NodePath.join(cwd, ".git/info/exclude"), "\n.t3code/\n");
        NodeFS.writeFileSync(
          NodePath.join(cwd, ".t3code/vcs.json"),
          JSON.stringify({
            mergeRequestCreation: {
              always: {
                labels: ["priority::normal"],
                commands: ["/assign @maintainer", "/request_review @review-bot"],
              },
              feature: { labels: ["dev::Feature"] },
              bugfix: { labels: ["dev::Bug"] },
            },
          }),
        );
        const reviews: Record<string, ReadonlyArray<FakeChangeRequest>> = {};
        const fake = createFakeSourceControlProvider({
          kind: "gitlab",
          prListByHeadSelector: reviews,
        });
        const { manager } = yield* makeManager({
          sourceControlProvider: {
            ...fake.service,
            createChangeRequest: (input) =>
              fake.service.createChangeRequest(input).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    const number = Object.keys(reviews).length + 1;
                    reviews[input.headSelector] = [
                      {
                        number,
                        title: input.title,
                        url: `https://gitlab.example/acme/app/-/merge_requests/${number}`,
                        headRefName: input.headSelector,
                        baseRefName: input.baseRefName,
                        isCrossRepository: false,
                      },
                    ];
                  }),
                ),
              ),
          },
          textGeneration: {
            generatePrContent: () =>
              Effect.succeed({
                title: "Layer change",
                body: "## Summary\nLayer change\n\n/assign @ai-choice\n/label ~ai-choice",
              }),
          },
        });
        yield* manager.manageStack({ cwd, action: "adopt", base: "main", branches });
        yield* runStackedAction(manager, { cwd, action: "create_pr" });
        const requests = fake.calls.filter((call) => call.operation === "createChangeRequest");
        expect(requests.map((call) => call.headSelector)).toEqual(branches);
        for (const [index, request] of requests.entries()) {
          expect(request.body).toContain("/assign @maintainer\n/request_review @review-bot");
          expect(request.body).toContain('/label ~"priority::normal"');
          expect(request.body).not.toContain("ai-choice");
          if (index === 0) expect(request.body).toContain('~"dev::Feature"');
          else if (index === 1) {
            expect(request.body).toContain('~"dev::Bug"');
            expect(request.body).not.toContain('~"dev::Feature"');
          } else expect(request.body).not.toContain("dev::");
        }
        yield* runStackedAction(manager, { cwd, action: "push" });
        yield* runStackedAction(manager, { cwd, action: "create_pr" });
        expect(created(fake.calls)).toHaveLength(3);
        const regenerated = yield* manager.generatePullRequestDescription({
          cwd,
          projectId: ProjectId.make("project"),
        });
        expect(regenerated.body).toBe("## Summary\nLayer change");
      }),
  );

  it.effect.each([undefined, "42"])(
    "regenerates from published branch commits against the existing PR target (reference: %s)",
    (reference) =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("t3code-regenerate-pr-");
        yield* initRepo(cwd);
        NodeFS.mkdirSync(NodePath.join(cwd, ".github"));
        NodeFS.mkdirSync(NodePath.join(cwd, ".t3code"));
        NodeFS.writeFileSync(
          NodePath.join(cwd, ".github/pull_request_template.md"),
          "## Summary\n\n## Testing",
        );
        NodeFS.writeFileSync(
          NodePath.join(cwd, ".t3code/change-request.md"),
          "Explain the user impact.",
        );
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "Add repository instructions"]);
        const remote = yield* createBareRemote();
        yield* runGit(cwd, ["remote", "add", "origin", remote]);
        yield* runGit(cwd, ["push", "-u", "origin", "main"]);
        yield* runGit(cwd, ["checkout", "-b", "release"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "release.txt"), "release only\n");
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "Release changes"]);
        yield* runGit(cwd, ["push", "-u", "origin", "release"]);
        yield* runGit(cwd, ["checkout", "-b", "feature"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "feature.txt"), "original\n");
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "Original feature"]);
        yield* runGit(cwd, ["push", "-u", "origin", "feature"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "feature.txt"), "current branch state\n");
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "Updated feature"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "feature.txt"), "uncommitted\n");
        NodeFS.mkdirSync(NodePath.join(cwd, "daten/sql"), { recursive: true });
        NodeFS.appendFileSync(NodePath.join(cwd, ".git/info/exclude"), "\n/daten/\n");
        NodeFS.writeFileSync(
          NodePath.join(cwd, "daten/sql/feature.sql"),
          "INSERT INTO permissions VALUES (123);\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(cwd, ".t3code/vcs.json"),
          JSON.stringify({
            hooks: {
              changeRequestContext: [
                "node",
                "-e",
                `const branch = process.env.T3_HEAD_BRANCH.replace(/[^A-Za-z0-9._-]/g, "_");
console.log(JSON.stringify([\`daten/sql/\${branch}.sql\`, \`notes/\${process.env.T3_BASE_BRANCH}.md\`]));`,
              ],
            },
          }),
        );
        let generated: TextGeneration.PrContentGenerationInput | undefined;
        const { manager, providerCalls } = yield* makeManager({
          textGeneration: {
            generatePrContent: (input) => {
              generated = input;
              return Effect.succeed({ title: "New title", body: "Fresh description" });
            },
          },
          providerScenario: {
            pullRequest: {
              number: 42,
              title: "Existing title",
              url: "https://github.com/pingdotgg/codething-mvp/pull/42",
              baseRefName: "release",
              headRefName: "feature",
            },
            prListSequence: [
              [
                {
                  number: 42,
                  title: "Existing title",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/42",
                  baseRefName: "release",
                  headRefName: "feature",
                },
              ],
            ],
          },
        });
        const result = yield* manager.generatePullRequestDescription({
          cwd,
          projectId: ProjectId.make("project"),
          instructions: "Explain the migration risk.",
          ...(reference === undefined ? {} : { reference }),
        });
        expect(result.title).toBe("New title");
        expect(result.body).toBe("Fresh description");
        expect(result.pullRequest).toMatchObject({
          number: 42,
          title: "Existing title",
          baseBranch: "release",
        });
        expect(generated?.policy?.changeRequestInstructions).toContain(
          "Explain the migration risk.",
        );
        expect(generated?.baseBranch).toBe("release");
        expect(generated?.commitSummary).toContain("Original feature");
        expect(generated?.commitSummary).not.toContain("Updated feature");
        expect(generated?.diffPatch).toContain("+original");
        expect(generated?.diffPatch).not.toContain("current branch state");
        expect(generated?.diffPatch).not.toContain("release only");
        expect(generated?.diffPatch).not.toContain("+uncommitted");
        expect(generated?.changeRequestTemplate).toBe("## Summary\n\n## Testing");
        expect(generated?.policy?.changeRequestInstructions).toContain("Explain the user impact.");
        expect(generated).toMatchObject({
          additionalContext: [
            { path: "daten/sql/feature.sql", content: "INSERT INTO permissions VALUES (123);\n" },
            { path: "notes/release.md", content: null },
          ],
        });
        expect(created(providerCalls).length > 0).toBe(false);
      }),
  );

  it.effect.each([false, true])(
    "regenerates a selected request from its own remote diff (fork: %s)",
    (isFork) =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("t3code-regenerate-selected-pr-");
        yield* initRepo(cwd);
        const remote = yield* createBareRemote();
        yield* runGit(cwd, ["remote", "add", "origin", remote]);
        yield* runGit(cwd, ["push", "-u", "origin", "main"]);
        yield* runGit(cwd, ["checkout", "-b", "selected"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "selected.txt"), "selected request change\n");
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "Selected request commit"]);
        yield* runGit(cwd, ["push", "-u", "origin", "selected"]);
        yield* runGit(cwd, ["checkout", "-b", "current", "main"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "current.txt"), "current branch change\n");
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "Current branch commit"]);
        NodeFS.writeFileSync(NodePath.join(cwd, "current.txt"), "uncommitted\n");
        const headBefore = yield* runGit(cwd, ["rev-parse", "HEAD"]);
        const statusBefore = yield* runGit(cwd, ["status", "--porcelain=v1"]);
        const selectedUrl = "https://github.com/pingdotgg/codething-mvp/pull/42";
        let generated: TextGeneration.PrContentGenerationInput | undefined;
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 42,
              title: "Old title",
              url: selectedUrl,
              baseRefName: "main",
              headRefName: "selected",
              isCrossRepository: isFork,
              headRepositoryNameWithOwner: isFork ? "contributor/fork" : "pingdotgg/codething-mvp",
            },
            repositoryCloneUrls: {
              "pingdotgg/codething-mvp": { url: remote, sshUrl: remote },
              "contributor/fork": { url: remote, sshUrl: remote },
            },
          },
          textGeneration: {
            generatePrContent: (input) => {
              generated = input;
              return Effect.succeed({ title: "Selected title", body: "Selected description" });
            },
          },
        });
        const result = yield* manager.generatePullRequestDescription({
          cwd,
          projectId: ProjectId.make("project"),
          reference: selectedUrl,
        });
        expect(result.title).toBe("Selected title");
        expect(result.body).toBe("Selected description");
        expect(result.pullRequest.number).toBe(42);
        expect(generated?.headBranch).toBe("selected");
        expect(generated?.commitSummary).toContain("Selected request commit");
        expect(generated?.commitSummary).not.toContain("Current branch commit");
        expect(generated?.diffPatch).toContain("+selected request change");
        expect(generated?.diffPatch).not.toContain("current branch change");
        expect(generated?.diffPatch).not.toContain("uncommitted");
        expect(yield* runGit(cwd, ["rev-parse", "HEAD"])).toEqual(headBefore);
        expect(yield* runGit(cwd, ["status", "--porcelain=v1"])).toEqual(statusBefore);
        expect(
          providerCalls.some(
            (call) => call.operation === "getChangeRequest" && call.reference === selectedUrl,
          ),
        ).toBe(true);
      }),
  );

  it.effect.each(["closed", "merged"] as const)(
    "refuses to regenerate a selected %s request",
    (state) =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("t3code-regenerate-closed-pr-");
        yield* initRepo(cwd);
        let generated = false;
        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 42,
              title: "Closed",
              url: "https://github.com/pingdotgg/codething-mvp/pull/42",
              baseRefName: "main",
              headRefName: "feature",
              state,
            },
          },
          textGeneration: {
            generatePrContent: () => {
              generated = true;
              return Effect.succeed({ title: "Unused", body: "Unused" });
            },
          },
        });
        const failure = yield* manager
          .generatePullRequestDescription({
            cwd,
            projectId: ProjectId.make("project"),
            reference: "42",
          })
          .pipe(Effect.flip);
        expect(failure._tag).toBe("GitManagerError");
        expect(generated).toBe(false);
      }),
  );

  it.effect.each(["missing PR", "detached HEAD"])(
    "refuses to regenerate a description with %s",
    (scenario) =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("t3code-regenerate-pr-");
        yield* initRepo(cwd);
        if (scenario === "detached HEAD") yield* runGit(cwd, ["checkout", "--detach"]);
        let generated = false;
        const { manager } = yield* makeManager({
          providerScenario: { prListSequence: [[]] },
          textGeneration: {
            generatePrContent: () => {
              generated = true;
              return Effect.succeed({ title: "Unused", body: "Unused" });
            },
          },
        });
        const failure = yield* manager
          .generatePullRequestDescription({
            cwd,
            projectId: ProjectId.make("project"),
          })
          .pipe(Effect.flip);
        expect(failure._tag).toBe("GitManagerError");
        expect(failure.message).toContain(
          scenario === "detached HEAD" ? "detached HEAD" : "no open change request",
        );
        expect(generated).toBe(false);
      }),
  );

  it.effect.each(["commit", "short-commit", "tag", "revision"] as const)(
    "creates a PR against the default branch with a legacy %s base setting",
    (kind) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "main", "trunk"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "trunk"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/legacy-base"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "feature\n");
        yield* runGit(repoDir, ["add", "feature.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
        const commit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["tag", "v1"]);
        const baseRef =
          kind === "commit"
            ? commit
            : kind === "short-commit"
              ? commit.slice(0, 12)
              : kind === "tag"
                ? "v1"
                : "HEAD~0";
        yield* runGit(repoDir, ["config", "branch.feature/legacy-base.gh-merge-base", baseRef]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/legacy-base"]);
        let generatedBase = "";
        let generatedSummary = "";
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: { defaultBranch: "trunk", prListSequence: [[], []] },
          textGeneration: {
            generatePrContent: (input) => {
              generatedBase = input.baseBranch;
              generatedSummary = input.commitSummary;
              return Effect.succeed({ title: "Feature PR", body: "Feature body" });
            },
          },
        });

        const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

        expect(result.pr.status).toBe("created");
        expect(generatedBase).toBe("trunk");
        expect(generatedSummary).toContain("Feature commit");
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "trunk" && call.headSelector === "feature/legacy-base",
          ),
        ).toBe(true);
      }),
  );

  it.effect.each([
    { name: "nearest open review", second: "open", first: "open", base: "stack/second" },
    { name: "older open review", second: "closed", first: "open", base: "stack/second" },
    { name: "merged reviews", second: "merged", first: "merged", base: "main" },
    { name: "stale local base", second: "merged", first: "merged", base: "main", managed: true },
    { name: "no reviews", second: null, first: null, base: "stack/second" },
    {
      name: "explicit target",
      second: "open",
      first: "open",
      base: "main",
      explicit: true,
    },
  ] as const)("selects the stacked MR target and description base for $name", (scenario) =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      if (scenario.explicit) {
        yield* runGit(cwd, ["config", "branch.stack/feature.gh-merge-base", "main"]);
      }
      if (scenario.name === "merged reviews" || scenario.name === "stale local base") {
        yield* runGit(cwd, ["push", "origin", "stack/second:main"]);
      }
      const prListByHeadSelector: Record<string, ReadonlyArray<FakeChangeRequest>> = {};
      for (const [head, state] of [
        ["stack/first", scenario.first],
        ["stack/second", scenario.second],
      ] as const) {
        if (!head || !state) continue;
        prListByHeadSelector[head] = [
          {
            number: head === "stack/first" ? 1 : 2,
            title: head,
            url: `https://github.com/example/repo/pull/${head === "stack/first" ? 1 : 2}`,
            headRefName: head,
            baseRefName: "main",
            state,
            isCrossRepository: false,
          },
        ];
      }
      let generated: Parameters<FakeGitTextGeneration["generatePrContent"]>[0] | undefined;
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { prListByHeadSelector },
        textGeneration: {
          generatePrContent: (input) => {
            generated = input;
            return Effect.succeed({ title: "Feature", body: "Feature only" });
          },
        },
      });

      if ("managed" in scenario) {
        yield* runGit(cwd, ["update-ref", "refs/remotes/origin/main", "main"]);
        yield* manager.manageStack({
          cwd,
          action: "adopt",
          base: "main",
          branches: ["stack/feature"],
        });
      }
      const result = yield* runStackedAction(manager, { cwd, action: "create_pr" });

      expect(result.pr).toMatchObject({ status: "created", baseBranch: scenario.base });
      expect(generated?.baseBranch).toBe(scenario.base);
      expect(generated?.commitSummary).toContain("Add feature");
      expect(generated?.commitSummary).toContain("Test feature");
      expect(generated?.diffPatch).toContain("+feature");
      if (
        scenario.base === "stack/second" ||
        scenario.name === "merged reviews" ||
        scenario.name === "stale local base"
      ) {
        expect(generated?.commitSummary.trim().split("\n")).toHaveLength(2);
        expect(generated?.diffSummary).not.toContain("first.txt");
        expect(generated?.diffPatch).not.toContain("second.txt");
        expect(created(providerCalls).some((call) => call.headSelector === "stack/first")).toBe(
          scenario.first === null,
        );
      }
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === scenario.base && call.headSelector === "stack/feature",
        ),
      ).toBe(true);
    }),
  );

  it.effect.each([
    { layer: "stack/second", action: "commit_push" },
    { layer: "stack/second", action: "push" },
    { layer: "stack/second", action: "push", retarget: true },
    { layer: "stack/second", action: "commit_push", retarget: true },
    { layer: "stack/second", action: "commit_push_pr" },
    { layer: "stack/second", action: "commit_push_pr", retarget: true },
    { layer: "stack/second", action: "commit" },
    { layer: "stack/feature", action: "commit_push" },
  ] as const)("maintains an adopted stack when publishing $layer with $action", (scenario) =>
    Effect.gen(function* () {
      const { layer, action } = scenario;
      const retarget = "retarget" in scenario && scenario.retarget;
      const cwd = yield* createStackedBranches();
      const branches = ["stack/first", "stack/second", "stack/feature"];
      const prListByHeadSelector = Object.fromEntries(
        branches.map((head, index) => [
          head,
          [
            {
              number: index + 1,
              title: head,
              url: `https://github.com/example/repo/pull/${index + 1}`,
              headRefName: head,
              baseRefName: retarget && head === layer ? "main" : (branches[index - 1] ?? "main"),
              state: "open" as const,
              isCrossRepository: false,
            },
          ],
        ]),
      );
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { kind: retarget ? "gitlab" : "github", prListByHeadSelector },
      });
      yield* runGit(cwd, ["checkout", layer]);
      yield* manager.manageStack({ cwd, action: "adopt", base: "main", branches });
      const previousTop = (yield* runGit(cwd, ["rev-parse", "stack/feature"])).stdout.trim();
      const previousMiddle = (yield* runGit(cwd, ["rev-parse", "stack/second"])).stdout.trim();
      NodeFS.writeFileSync(NodePath.join(cwd, "updated-layer.txt"), "review fix\n");
      if (action === "push") {
        yield* runGit(cwd, ["add", "updated-layer.txt"]);
        yield* runGit(cwd, ["commit", "-m", "Address review"]);
      }
      const result = yield* runStackedAction(manager, {
        cwd,
        action,
        commitMessage: "Address review",
      });
      expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(layer);
      expect(created(providerCalls)).toEqual([]);
      if (action !== "commit") {
        expect(result.toast.title).toMatch(/^Pushed(?: [0-9a-f]{7})? to origin\//);
        expect(result.toast.cta).toMatchObject({
          kind: "open_pr",
          label: retarget ? "View MR" : "View PR",
        });
        const snapshot = (yield* manager
          .subscribeWorkflowProgress({ cwd })
          .pipe(Stream.take(1), Stream.runCollect))[0];
        expect(
          snapshot?.steps
            .filter((step) => step.id.endsWith(":review"))
            .map((step) => [step.group, step.label, step.state]),
        ).toEqual(retarget ? [[layer, "Change MR target", "completed"]] : []);
        expect(providerCalls.filter((call) => call.operation === "retargetChangeRequest")).toEqual(
          retarget
            ? [
                {
                  operation: "retargetChangeRequest",
                  reference: "https://github.com/example/repo/pull/2",
                  baseBranch: "stack/first",
                },
              ]
            : [],
        );
      }
      const top = (yield* runGit(cwd, ["rev-parse", "stack/feature"])).stdout.trim();
      if (action === "commit") {
        expect(top).toBe(previousTop);
        expect(result.push.status).toBe("skipped_not_requested");
      } else {
        expect(
          (yield* runGit(cwd, ["show", "stack/feature:updated-layer.txt"])).stdout.trim(),
        ).toBe("review fix");
        expect(
          (yield* runGit(cwd, ["rev-parse", "refs/remotes/origin/stack/feature"])).stdout.trim(),
        ).toBe(layer === "stack/feature" ? top : previousTop);
        if (layer === "stack/feature")
          expect((yield* runGit(cwd, ["rev-parse", "stack/second"])).stdout.trim()).toBe(
            previousMiddle,
          );
      }
      if (layer === "stack/second")
        expect((yield* manager.listRewriteableCommits({ cwd })).commits).toHaveLength(2);
    }),
  );

  it.effect.each(["adopt", "edit", "update", "push", "commit_push", "push-middle"] as const)(
    "updates GitLab MR dependencies only when publishing: %s",
    (action) =>
      Effect.gen(function* () {
        const cwd = yield* createStackedBranches();
        const branches = ["stack/first", "stack/second", "stack/feature"];
        const reviews = Object.fromEntries(
          branches.map((branch, index) => [
            branch,
            [
              {
                number: index + 1,
                title: branch,
                url: `https://gitlab.example/acme/app/-/merge_requests/${index + 1}`,
                headRefName: branch,
                baseRefName: branches[index - 1] ?? "main",
                state: "open" as const,
              },
            ],
          ]),
        );
        const fake = createFakeSourceControlProvider({
          kind: "gitlab",
          prListByHeadSelector: reviews,
        });
        const edges = new Map<string, { id: string; url: string | null }[]>();
        let id = 0;
        const { manager } = yield* makeManager({
          sourceControlProvider: {
            ...fake.service,
            changeRequestDependencies: {
              list: ({ reference }) => Effect.succeed(edges.get(reference) ?? []),
              add: ({ reference, blockingReference }) =>
                Effect.sync(() => {
                  const edge = { id: String(++id), url: blockingReference };
                  edges.set(reference, [...(edges.get(reference) ?? []), edge]);
                  return edge;
                }),
              remove: ({ reference, id }) =>
                Effect.sync(() => {
                  edges.set(
                    reference,
                    (edges.get(reference) ?? []).filter((edge) => edge.id !== id),
                  );
                }),
            },
          },
        });
        if (action !== "adopt")
          yield* manager.manageStack({ cwd, action: "adopt", base: "main", branches });
        edges.clear();
        fake.calls.length = 0;
        const publishing =
          action === "push" || action === "commit_push" || action === "push-middle";
        if (action === "push" || action === "commit_push" || action === "push-middle") {
          yield* runGit(cwd, [
            "checkout",
            action === "push-middle" ? "stack/second" : "stack/feature",
          ]);
          yield* runStackedAction(manager, {
            cwd,
            action: action === "push-middle" ? "push" : action,
          });
        } else {
          yield* manager.manageStack({ cwd, action, base: "main", branches });
        }
        expect(edges.get(reviews["stack/second"]![0]!.url)?.map((edge) => edge.url)).toEqual(
          !publishing ? undefined : [reviews["stack/first"]![0]!.url],
        );
        expect(edges.get(reviews["stack/feature"]![0]!.url)?.map((edge) => edge.url)).toEqual(
          !publishing || action === "push-middle" ? undefined : [reviews["stack/second"]![0]!.url],
        );
        expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout.trim()).toBe("");
        expect(created(fake.calls)).toEqual([]);
        if (!publishing) expect(fake.calls).toEqual([]);
      }),
  );

  it.effect.each(
    (["stack/first", "stack/second", "stack/feature"] as const).flatMap((layer) =>
      (["commit_push", "commit_push_pr"] as const).map((action) => ({ layer, action })),
    ),
  )(
    "publishes missing GitLab reviews bottom-up only through $layer with $action for an inferred local stack",
    ({ layer, action }) =>
      Effect.gen(function* () {
        const cwd = yield* createStackedBranches();
        const branches = ["stack/first", "stack/second", "stack/feature"];
        for (const branch of branches) {
          yield* runGit(cwd, ["push", "origin", "--delete", branch]);
          yield* runGit(cwd, ["branch", "--unset-upstream", branch]);
        }
        yield* runGit(cwd, ["checkout", layer]);
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: { kind: "gitlab", prListOtherwise: [] },
        });
        NodeFS.writeFileSync(NodePath.join(cwd, "review-fix.txt"), "fix\n");
        const linked: string[] = [];
        const result = yield* runStackedAction(
          manager,
          {
            cwd,
            action,
            commitMessage: "Review fix",
          },
          {
            onPullRequest: (pr) =>
              Effect.sync(() => {
                if (pr.headBranch) linked.push(pr.headBranch);
              }),
          },
        );
        expect(result.push.status).toBe("pushed");
        const createsReviews = action === "commit_push_pr";
        expect(result.pr.status).toBe(createsReviews ? "created" : "skipped_not_requested");
        const prefix = branches.slice(0, branches.indexOf(layer) + 1);
        expect(linked).toEqual(createsReviews ? prefix : []);
        const snapshot = (yield* manager
          .subscribeWorkflowProgress({ cwd })
          .pipe(Stream.take(1), Stream.runCollect))[0];
        expect(snapshot?.state).toBe("completed");
        expect(
          snapshot?.steps
            .filter((step) => step.id.endsWith(":review"))
            .map((step) => [step.group, step.label, step.state]),
        ).toEqual(createsReviews ? prefix.map((branch) => [branch, "Create MR", "completed"]) : []);
        expect(created(providerCalls).map((call) => [call.headSelector, call.baseRefName])).toEqual(
          createsReviews
            ? prefix.map((branch, index) => [branch, branches[index - 1] ?? "main"])
            : [],
        );
        const remote = (yield* runGit(cwd, ["remote", "get-url", "origin"])).stdout.trim();
        for (const branch of prefix)
          expect(
            (yield* runGit(cwd, [`--git-dir=${remote}`, "rev-parse", `refs/heads/${branch}`]))
              .stdout,
          ).toBe((yield* runGit(cwd, ["rev-parse", branch])).stdout);
        for (const branch of branches.slice(prefix.length)) {
          expect((yield* runGit(cwd, ["show", `${branch}:review-fix.txt`])).stdout).toBe("fix\n");
          const missing = yield* (yield* GitVcsDriver.GitVcsDriver).execute({
            cwd: remote,
            operation: "test",
            args: ["show-ref", "--verify", `refs/heads/${branch}`],
            allowNonZeroExit: true,
          });
          expect(missing.exitCode).not.toBe(0);
        }
        expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(layer);
      }),
  );

  it.effect(
    "reuses successful lower reviews after a higher review fails without repushing or touching upper layers",
    () =>
      Effect.gen(function* () {
        const cwd = yield* createStackedBranches();
        yield* runGit(cwd, ["checkout", "stack/second"]);
        const known: Record<string, ReadonlyArray<FakeChangeRequest>> = {};
        const fake = createFakeSourceControlProvider({
          kind: "gitlab",
          prListByHeadSelector: known,
        });
        let fail = true;
        const { manager } = yield* makeManager({
          sourceControlProvider: {
            ...fake.service,
            createChangeRequest: (input) => {
              if (input.headSelector === "stack/second" && fail) {
                fail = false;
                return Effect.fail(
                  new SourceControlProviderFailure({
                    provider: fake.service.kind,
                    operation: "createChangeRequest",
                    cwd: input.cwd,
                    detail: "Review creation failed",
                  }),
                );
              }
              return fake.service.createChangeRequest(input).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    known[input.headSelector] = [
                      {
                        number: Object.keys(known).length + 1,
                        title: input.title,
                        url: `https://gitlab.example/reviews/${input.headSelector}`,
                        headRefName: input.headSelector,
                        baseRefName: input.baseRefName,
                        state: "open",
                        isCrossRepository: false,
                      },
                    ];
                  }),
                ),
              );
            },
          },
        });
        yield* manager.manageStack({
          cwd,
          action: "adopt",
          base: "main",
          branches: ["stack/first", "stack/second", "stack/feature"],
        });
        NodeFS.writeFileSync(NodePath.join(cwd, "retry.txt"), "retry\n");
        const linked: string[] = [];
        yield* manager
          .runStackedAction(
            {
              cwd,
              actionId: "test-link-partial-stack",
              action: "commit_push_pr",
              commitMessage: "Update middle",
              splitCommits: false,
            },
            {
              onPullRequest: (pr) =>
                Effect.sync(() => {
                  linked.push(pr.headBranch!);
                }),
            },
          )
          .pipe(Effect.flip);
        expect(linked).toEqual(["stack/first"]);
        expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(
          "stack/second",
        );
        yield* runStackedAction(manager, { cwd, action: "create_pr" });
        expect(created(fake.calls).map((call) => call.headSelector)).toEqual([
          "stack/first",
          "stack/second",
        ]);
        expect(known["stack/feature"]).toBeUndefined();
        expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(
          "stack/second",
        );
      }),
  );

  it.effect.each(["include", "keep", "ahead"] as const)(
    "Update stack deletes a squash-merged branch only with the latest base: %s",
    (mode) =>
      Effect.gen(function* () {
        const cwd = yield* createStackedBranches();
        const branches = ["stack/first", "stack/second", "stack/feature"];
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: { failWith: "The review host must not be contacted" },
        });
        yield* manager.manageStack({ cwd, action: "adopt", base: "main", branches });
        yield* runGit(cwd, ["checkout", "main"]);
        yield* runGit(cwd, ["merge", "--squash", "stack/first"]);
        yield* runGit(cwd, ["commit", "-m", "Squash merged first"]);
        yield* runGit(cwd, ["push", "origin", "main"]);
        if (mode === "ahead") {
          yield* runGit(cwd, ["checkout", "stack/first"]);
          NodeFS.writeFileSync(NodePath.join(cwd, "unmerged.txt"), "keep\n");
          yield* runGit(cwd, ["add", "unmerged.txt"]);
          yield* runGit(cwd, ["commit", "-m", "Unmerged follow-up"]);
        }
        yield* runGit(cwd, ["checkout", "stack/second"]);
        providerCalls.length = 0;
        const result = yield* manager.manageStack({
          cwd,
          action: "update",
          includeLatestBase: mode !== "keep",
          branches: branches.slice(1),
        });
        const refs = (yield* runGit(cwd, [
          "for-each-ref",
          "--format=%(refname:strip=2)",
          "refs/heads",
        ])).stdout.split("\n");
        expect(refs.includes("stack/first")).toBe(mode !== "include");
        expect(result.layers.map((layer) => layer.branch)).toEqual(
          mode === "include" ? branches.slice(1) : branches,
        );
        expect(providerCalls).toEqual([]);
        if (mode === "ahead")
          expect((yield* runGit(cwd, ["show", "stack/first:unmerged.txt"])).stdout.trim()).toBe(
            "keep",
          );
      }),
  );
  it.effect("drops a merged lower layer before publishing the next layer against main", () =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      yield* runGit(cwd, ["checkout", "stack/second"]);
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          kind: "gitlab",
          prListByHeadSelector: {
            "stack/first": [
              {
                number: 1,
                title: "Merged",
                url: "https://gitlab.example/reviews/1",
                headRefName: "stack/first",
                baseRefName: "main",
                state: "merged",
                isCrossRepository: false,
              },
            ],
          },
        },
      });
      yield* manager.manageStack({
        cwd,
        action: "adopt",
        base: "main",
        branches: ["stack/first", "stack/second", "stack/feature"],
      });
      yield* runGit(cwd, ["branch", "-f", "main", "stack/first"]);
      yield* runGit(cwd, ["push", "origin", "main"]);
      yield* runStackedAction(manager, { cwd, action: "push" });
      expect(created(providerCalls)).toEqual([]);
      yield* runStackedAction(manager, { cwd, action: "create_pr" });
      expect(created(providerCalls).map((call) => [call.headSelector, call.baseRefName])).toEqual([
        ["stack/second", "main"],
      ]);
      expect((yield* manager.stackStatus({ cwd })).layers.map((layer) => layer.branch)).toEqual([
        "stack/second",
        "stack/feature",
      ]);
    }),
  );

  it.effect("creates a GitLab stacked MR from only the two commits above its parent", () =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      const git = yield* GitVcsDriver.GitVcsDriver;
      const calls: SourceControlHost.SourceControlProcessInput[] = [];
      let created = false;
      const blockers = new Map<
        number,
        { id: number; blocking_merge_request: { web_url: string } }[]
      >();
      const provider = yield* gitLabDriver.make.pipe(
        Effect.map((instance) => instance.sourceControl),
        Effect.provide(
          Layer.mergeAll(
            TestSourceControlHost.layer({
              git: { execute: git.execute },
              process: {
                run: (input) =>
                  Effect.sync(() => {
                    calls.push(input);
                    const dependency = input.args
                      .find((arg) => arg.includes("/merge_requests/"))
                      ?.match(/\/merge_requests\/(\d+)(\/blocks(?:\?per_page=100)?)?$/);
                    if (dependency) {
                      const iid = Number(dependency[1]);
                      if (!dependency[2]) {
                        return TestSourceControlHost.processOutput(JSON.stringify({ id: iid }));
                      }
                      const edges = blockers.get(iid) ?? [];
                      if (input.args.includes("POST")) {
                        const parent = input.args
                          .find((arg) => arg.startsWith("blocking_merge_request_id="))!
                          .split("=")[1];
                        const edge = {
                          id: iid,
                          blocking_merge_request: {
                            web_url: `https://gitlab.example/group/repo/-/merge_requests/${parent}`,
                          },
                        };
                        blockers.set(iid, [...edges, edge]);
                        return TestSourceControlHost.processOutput(JSON.stringify(edge));
                      }
                      return TestSourceControlHost.processOutput(JSON.stringify(edges));
                    }
                    if (input.args.includes("POST")) {
                      created = true;
                      return TestSourceControlHost.processOutput("{}");
                    }
                    if (input.args.includes("projects/:fullpath/merge_requests")) {
                      const first = input.args.includes("source_branch=stack/first");
                      const parent = input.args.includes("source_branch=stack/second");
                      const feature = input.args.includes("source_branch=stack/feature");
                      return TestSourceControlHost.processOutput(
                        JSON.stringify(
                          first || parent || (feature && created)
                            ? [
                                {
                                  iid: first ? 1 : parent ? 2 : 3,
                                  title: first
                                    ? "First layer"
                                    : parent
                                      ? "Second layer"
                                      : "Feature",
                                  web_url: `https://gitlab.example/group/repo/-/merge_requests/${first ? 1 : parent ? 2 : 3}`,
                                  source_branch: first
                                    ? "stack/first"
                                    : parent
                                      ? "stack/second"
                                      : "stack/feature",
                                  target_branch: first
                                    ? "main"
                                    : parent
                                      ? "stack/first"
                                      : "stack/second",
                                  state: "opened",
                                  source_project_id: 1,
                                  target_project_id: 1,
                                },
                              ]
                            : [],
                        ),
                      );
                    }
                    if (input.args.includes("projects/:fullpath")) {
                      return TestSourceControlHost.processOutput(
                        JSON.stringify({
                          default_branch: "main",
                          remove_source_branch_after_merge: false,
                        }),
                      );
                    }
                    throw new Error(`Unexpected GitLab call: ${input.args.join(" ")}`);
                  }),
              },
            }),
            SourceControlRateLimit.layer,
            FeatureFlags.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("Unexpected HTTP request")),
            ),
          ),
        ),
      );
      let generated: Parameters<FakeGitTextGeneration["generatePrContent"]>[0] | undefined;
      const { manager } = yield* makeManager({
        sourceControlProvider: provider,
        textGeneration: {
          generatePrContent: (input) => {
            generated = input;
            return Effect.succeed({ title: "Feature", body: "Feature only" });
          },
        },
      });

      yield* manager.manageStack({
        cwd,
        action: "adopt",
        base: "main",
        branches: ["stack/second", "stack/feature"],
      });
      const result = yield* runStackedAction(manager, { cwd, action: "create_pr" });

      expect(result.pr).toMatchObject({ status: "created", baseBranch: "stack/second", number: 3 });
      expect(generated?.baseBranch).toBe("stack/second");
      expect(generated?.commitSummary.trim().split("\n")).toHaveLength(2);
      expect(generated?.diffPatch).toContain("+feature");
      expect(generated?.diffPatch).not.toContain("second.txt");
      expect(
        calls.find(
          (call) =>
            call.args.includes("POST") && call.args.includes("projects/:fullpath/merge_requests"),
        )?.args,
      ).toContain("target_branch=stack/second");

      const regenerated = yield* manager.generatePullRequestDescription({
        cwd,
        projectId: ProjectId.make("project"),
      });

      expect(regenerated.pullRequest.baseBranch).toBe("stack/second");
      expect(generated?.baseBranch).toBe("stack/second");
      expect(generated?.commitSummary.trim().split("\n")).toHaveLength(2);
      expect(generated?.diffPatch).not.toContain("second.txt");
      expect(
        calls.filter(
          (call) =>
            call.args.includes("POST") && call.args.includes("projects/:fullpath/merge_requests"),
        ),
      ).toHaveLength(1);
    }),
  );

  it.effect("uses the local hierarchy when a remote review alias shares the parent commit", () =>
    Effect.gen(function* () {
      const cwd = yield* createStackedBranches();
      yield* runGit(cwd, ["push", "origin", "stack/second:stack/alias"]);
      const prListByHeadSelector: Record<string, ReadonlyArray<FakeChangeRequest>> = {};
      for (const [index, head] of ["stack/second", "stack/alias"].entries()) {
        prListByHeadSelector[head] = [
          {
            number: index + 1,
            title: head,
            url: `https://github.com/example/repo/pull/${index + 1}`,
            headRefName: head,
            baseRefName: "main",
          },
        ];
      }
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { prListByHeadSelector },
      });

      const result = yield* runStackedAction(manager, { cwd, action: "create_pr" });
      expect(result.pr).toMatchObject({ status: "created", baseBranch: "stack/second" });
      expect(
        created(providerCalls).some(
          (call) => call.headSelector === "stack/feature" && call.baseRefName === "stack/second",
        ),
      ).toBe(true);
    }),
  );

  it.effect(
    "ignores unrelated branches, merged ancestors, and fork reviews when detecting a stack",
    () =>
      Effect.gen(function* () {
        const cwd = yield* createStackedBranches();
        yield* runGit(cwd, ["push", "origin", "stack/first:main"]);
        yield* runGit(cwd, ["checkout", "-b", "unrelated", "main"]);
        yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Unrelated change"]);
        yield* runGit(cwd, ["push", "origin", "unrelated"]);
        yield* runGit(cwd, ["checkout", "stack/feature"]);
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListByHeadSelector: {
              "stack/second": [
                {
                  number: 2,
                  title: "Fork's second branch",
                  url: "https://github.com/example/repo/pull/2",
                  headRefName: "stack/second",
                  baseRefName: "main",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "another/fork",
                  headRepositoryOwnerLogin: "another",
                },
              ],
            },
          },
        });

        const result = yield* runStackedAction(manager, { cwd, action: "create_pr" });

        expect(result.pr).toMatchObject({ status: "created", baseBranch: "stack/second" });
        expect(listedSelectors(providerCalls).includes("unrelated")).toBe(false);
        expect(listedSelectors(providerCalls).includes("stack/first")).toBe(false);
      }),
  );

  it.effect("generates PR content from the created worktree's selected remote base", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const upstreamDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "upstream", upstreamDir]);
      yield* runGit(repoDir, ["checkout", "-b", "fork-release"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork.txt"), "fork-only work\n");
      NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".github/pull_request_template.md"),
        "Fork template",
      );
      yield* runGit(repoDir, ["add", "."]);
      yield* runGit(repoDir, ["commit", "-m", "Fork release commit"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/release"]);
      yield* runGit(repoDir, ["checkout", "-b", "stable", "main"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "upstream.txt"), "upstream-only work\n");
      NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
      NodeFS.writeFileSync(
        NodePath.join(repoDir, ".github/pull_request_template.md"),
        "Upstream template",
      );
      yield* runGit(repoDir, ["add", "."]);
      yield* runGit(repoDir, ["commit", "-m", "Upstream release commit"]);
      yield* runGit(repoDir, ["push", "-u", "upstream", "stable:release"]);
      yield* runGit(repoDir, ["branch", "upstream/release", "fork-release"]);

      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fetched = yield* driver.fetchWorktreeBaseCommit({ cwd: repoDir, refName: "stable" });
      expect(fetched).not.toBeNull();
      const worktreePath = NodePath.join(yield* makeTempDir("t3code-git-worktrees-"), "feature");
      yield* driver.createWorktree({
        cwd: repoDir,
        path: worktreePath,
        refName: fetched!.commitSha,
        newRefName: "feature/from-upstream",
        baseRefName: `refs/remotes/${fetched!.remoteRefName}`,
      });
      NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature work\n");
      yield* runGit(worktreePath, ["add", "feature.txt"]);
      yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);
      yield* runGit(worktreePath, ["push", "-u", "origin", "feature/from-upstream"]);

      const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: { prListSequence: [[], []] },
        textGeneration: {
          generatePrContent: (input) => {
            generatedInputs.push(input);
            return Effect.succeed({ title: "Feature PR", body: "Feature body" });
          },
        },
      });
      const result = yield* runStackedAction(manager, { cwd: worktreePath, action: "create_pr" });

      expect(result.pr.status).toBe("created");
      expect(generatedInputs).toHaveLength(1);
      const generated = generatedInputs[0]!;
      expect.soft(generated.commitSummary).toContain("Feature commit");
      expect.soft(generated.commitSummary).not.toContain("Upstream release commit");
      expect.soft(generated.commitSummary).not.toContain("Fork release commit");
      expect.soft(generated.diffSummary).toContain("feature.txt");
      expect.soft(generated.diffSummary).not.toContain("upstream.txt");
      expect.soft(generated.diffSummary).not.toContain("fork.txt");
      expect.soft(generated.diffPatch).toContain("+feature work");
      expect.soft(generated.diffPatch).not.toContain("upstream-only work");
      expect.soft(generated.diffPatch).not.toContain("fork-only work");
      expect.soft(generated.changeRequestTemplate).toBe("Upstream template");
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === "release" && call.headSelector === "feature/from-upstream",
        ),
      ).toBe(true);
    }),
  );

  it.effect("generates PR content from branch changes when the remote base advances", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(remoteDir, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/main"]);

      const driver = yield* GitVcsDriver.GitVcsDriver;
      const worktreePath = NodePath.join(yield* makeTempDir("t3code-git-worktrees-"), "feature");
      yield* driver.createWorktree({
        cwd: repoDir,
        path: worktreePath,
        refName: "main",
        newRefName: "feature/remote-base",
        baseRefName: "main",
      });
      NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature\n");
      yield* runGit(worktreePath, ["add", "feature.txt"]);
      yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);

      const peerDir = yield* makeTempDir("t3code-git-peer-");
      yield* runGit(peerDir, ["clone", remoteDir, "."]);
      yield* runGit(peerDir, ["config", "user.email", "peer@example.com"]);
      yield* runGit(peerDir, ["config", "user.name", "Peer User"]);
      NodeFS.writeFileSync(NodePath.join(peerDir, "remote.txt"), "remote\n");
      NodeFS.mkdirSync(NodePath.join(peerDir, ".github"));
      NodeFS.writeFileSync(
        NodePath.join(peerDir, ".github/pull_request_template.md"),
        "Updated main template",
      );
      yield* runGit(peerDir, ["add", "."]);
      yield* runGit(peerDir, ["commit", "-m", "Remote base commit"]);
      yield* runGit(peerDir, ["push", "origin", "main"]);

      NodeFS.writeFileSync(NodePath.join(peerDir, "later-main.txt"), "unrelated\n");
      yield* runGit(peerDir, ["add", "later-main.txt"]);
      yield* runGit(peerDir, ["commit", "-m", "Later main commit"]);
      yield* runGit(peerDir, ["push", "origin", "main"]);
      yield* runGit(worktreePath, ["fetch", "origin"]);
      yield* runGit(worktreePath, ["rebase", "origin/main"]);

      const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
      const changes = preview.sources.find((source) => source.kind === "branch-range")!;
      expect.soft(changes.files).toEqual([
        {
          path: "feature.txt",
          previousPath: null,
          changeType: "new",
          additions: 1,
          deletions: 0,
        },
      ]);
      yield* runGit(worktreePath, ["push", "-u", "origin", "feature/remote-base"]);

      const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequence: [[], []],
        },
        textGeneration: {
          generatePrContent: (input) => {
            generatedInputs.push(input);
            return Effect.succeed({ title: "Feature PR", body: "Feature body" });
          },
        },
      });

      const result = yield* runStackedAction(manager, {
        cwd: worktreePath,
        action: "create_pr",
      });

      expect(result.pr.status).toBe("created");
      expect(generatedInputs).toHaveLength(1);
      const generated = generatedInputs[0]!;
      expect.soft(generated.baseBranch).toBe("main");
      expect.soft(generated.commitSummary.trim()).toMatch(/^[a-f0-9]+ Feature commit$/);
      expect.soft(generated.diffSummary).toContain("feature.txt");
      expect.soft(generated.diffSummary).toContain("1 file changed, 1 insertion(+)");
      expect.soft(generated.diffPatch).toContain("+feature");
      expect.soft(generated.diffPatch).not.toContain("remote.txt");
      expect.soft(generated.diffPatch).not.toContain("later-main.txt");
      expect.soft(generated.diffPatch).not.toContain("pull_request_template.md");
      expect.soft(generated.changeRequestTemplate).toBe("Updated main template");
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === "main" && call.headSelector === "feature/remote-base",
        ),
      ).toBe(true);
    }),
  );

  it.effect(
    "creates a new PR instead of reusing an unrelated fork PR with the same head branch",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/no-fork-match"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "origin", "main"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
        yield* runGit(repoDir, ["add", "changes.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/no-fork-match"]);

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListSequence: [
              [
                {
                  number: 1661,
                  title: "Fork PR with same branch name",
                  url: "https://github.com/pingdotgg/t3code/pull/1661",
                  baseRefName: "main",
                  headRefName: "feature/no-fork-match",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "lnieuwenhuis/t3code",
                  headRepositoryOwnerLogin: "lnieuwenhuis",
                },
              ],
              [
                {
                  number: 188,
                  title: "Add stacked git actions",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/188",
                  baseRefName: "main",
                  headRefName: "feature/no-fork-match",
                  state: "open",
                  isCrossRepository: false,
                },
              ],
            ],
          },
        });
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("created");
        expect(result.pr.number).toBe(188);
        expect(result.toast).toEqual({
          title: "Created PR #188",
          description: "Add stacked git actions",
          cta: {
            kind: "open_pr",
            label: "View PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/188",
          },
        });
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "main" && call.headSelector === "feature/no-fork-match",
          ),
        ).toBe(true);
      }),
  );

  it.effect.each(["github", "gitlab"] as const)(
    "creates fork requests with provider-specific source identity (%s)",
    (kind) =>
      Effect.gen(function* () {
        const sourceRepository =
          kind === "gitlab" ? "octocat/subgroup/renamed-fork" : "octocat/renamed-fork";
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const forkDir = yield* createBareRemote();
        const targetDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        // A lone remote would be treated as the base repository.
        yield* runGit(repoDir, [
          "remote",
          "add",
          "origin",
          `git@${kind}.com:pingdotgg/codething-mvp.git`,
        ]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          `git@${kind}.com:pingdotgg/codething-mvp.git`,
          targetDir,
        );
        yield* runGit(repoDir, ["push", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
        yield* runGit(repoDir, ["add", "changes.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Feature commit"]);
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
        yield* runGit(repoDir, ["checkout", "-b", "t3code/pr-91/statemachine"]);
        yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork-seed",
          `git@${kind}.com:${sourceRepository}.git`,
          forkDir,
        );

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            kind,
            prListSequenceByHeadSelector: {
              statemachine: [
                [],
                [
                  {
                    number: 188,
                    title: "Add stacked git actions",
                    url: "https://github.com/pingdotgg/codething-mvp/pull/188",
                    baseRefName: "main",
                    headRefName: "statemachine",
                    state: "open",
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: sourceRepository,
                    headRepositoryOwnerLogin: "octocat",
                  },
                ],
              ],
            },
          },
        });

        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit_push_pr",
        });

        expect(result.pr.status).toBe("created");
        expect(result.pr.number).toBe(188);
        expect(
          providerCalls.find((call) => call.operation === "createChangeRequest"),
        ).toMatchObject({
          source:
            kind === "gitlab"
              ? { repository: sourceRepository, refName: "statemachine" }
              : undefined,
        });
        expect(
          created(providerCalls).some(
            (call) => call.baseRefName === "main" && call.headSelector === "octocat:statemachine",
          ),
        ).toBe(true);
        expect(
          created(providerCalls).some(
            (call) =>
              call.baseRefName === "statemachine" && call.headSelector === "octocat:statemachine",
          ),
        ).toBe(false);
      }),
  );

  it.effect("creates a fork PR from origin into the upstream remote the provider targets", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", forkDir]);
      yield* runGit(repoDir, [
        "remote",
        "add",
        "upstream",
        "git@github.com:pingdotgg/codething-mvp.git",
      ]);
      const targetDir = yield* createBareRemote();
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "upstream",
        "git@github.com:pingdotgg/codething-mvp.git",
        targetDir,
      );
      yield* runGit(repoDir, ["push", "upstream", "main"]);
      yield* runGit(repoDir, ["config", "remote.upstream.gh-resolved", "base"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/fork-only"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork-only.txt"), "fork only\n");
      yield* runGit(repoDir, ["add", "fork-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Fork-only commit"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/fork-only"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:octocat/codething-mvp.git",
        forkDir,
      );

      const { service, calls } = createFakeSourceControlProvider({ prListSequence: [[], []] });
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          createsChangeRequestsIn: ({ repository }) =>
            Effect.succeed(repository === "pingdotgg/codething-mvp"),
        },
      });
      const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

      expect(result.pr.status).toBe("created");
      expect(created(calls)).toEqual([
        { baseRefName: "main", headSelector: "octocat:feature/fork-only" },
      ]);
    }),
  );

  it.effect("reads a TanStack Source pull request URL with Source in a GitHub checkout", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const url = "https://source.tanstack.com/@pingdotgg/t3code/pull/49038";
      const source = createFakeSourceControlProvider({
        kind: "tanstack-source",
        pullRequest: {
          number: 49038,
          title: "Private fix",
          url,
          baseRefName: "main",
          headRefName: "t3/fix",
          state: "open",
        },
      });
      const { manager, providerCalls } = yield* makeManager({
        providersByKind: { "tanstack-source": source.service },
      });
      const { pullRequest } = yield* manager.resolvePullRequest({ cwd: repoDir, reference: url });
      expect(pullRequest.url).toBe(url);
      expect(source.calls.map((call) => call.operation)).toContain("getChangeRequest");
      expect(providerCalls).toEqual([]);
    }),
  );

  it.effect(
    "finds a branch's TanStack Source PR when it tracks a Source remote in a GitHub checkout",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const companionDir = yield* createBareRemote();
        const companionUrl = "https://source.tanstack.com/@pingdotgg/t3code.private.git";
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "https://github.com/pingdotgg/t3code.git",
          originDir,
        );
        yield* runGit(repoDir, ["push", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "pingdotgg",
          companionUrl,
          companionDir,
        );
        yield* runGit(repoDir, [
          "config",
          "remote.pingdotgg.fetch",
          "+refs/heads/*:refs/remotes/pingdotgg/*",
        ]);
        yield* runGit(repoDir, ["checkout", "-b", "t3/private-fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "private.txt"), "private\n");
        yield* runGit(repoDir, ["add", "private.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Private fix"]);
        yield* runGit(repoDir, ["push", "-u", "pingdotgg", "t3/private-fix"]);
        const url = "https://source.tanstack.com/@pingdotgg/t3code/pull/42";
        const source = createFakeSourceControlProvider({
          kind: "tanstack-source",
          prListOtherwise: [
            {
              number: 42,
              title: "Private fix",
              url,
              baseRefName: "main",
              headRefName: "t3/private-fix",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "pingdotgg/t3code.private",
              headRepositoryOwnerLogin: "pingdotgg",
            },
          ],
        });
        const { manager, providerCalls } = yield* makeManager({
          providersByKind: {
            "tanstack-source": {
              ...source.service,
              // Source spells the owner `@owner` in its URLs; its provider reads past that.
              repositoryNameFromRemoteUrl: (remoteUrl) =>
                remoteUrl === companionUrl ? "pingdotgg/t3code.private" : null,
            },
          },
        });
        const remote = yield* manager.remoteStatus({ cwd: repoDir });
        expect(remote?.pr).toMatchObject({ number: 42, url });
        expect(providerCalls.some((call) => call.operation === "listChangeRequests")).toBe(false);
      }),
  );

  // regression: a Source PR synced from a fork names its head only by Source's pull ref, and the
  // same number on a GitHub checkout's origin is an unrelated pull request
  it.effect("fetches a Source pull ref head from Source in a GitHub checkout's worktree", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const sourceDir = yield* createBareRemote();
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "https://github.com/acme/web.git",
        originDir,
      );
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "github-pr-42"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "github.txt"), "unrelated\n");
      yield* runGit(repoDir, ["add", "github.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Unrelated GitHub PR"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/42/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "source-pr-42"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "source.txt"), "source head\n");
      yield* runGit(repoDir, ["add", "source.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Source PR head"]);
      const expectedHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const sourceUrl = "https://source.tanstack.com/@acme/web.git";
      yield* runGit(repoDir, ["config", `url.${sourceDir}.insteadOf`, sourceUrl]);
      yield* runGit(repoDir, ["push", sourceUrl, "HEAD:refs/pull/42/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "github-pr-42", "source-pr-42"]);

      const url = "https://source.tanstack.com/@acme/web/pull/42";
      const source = createFakeSourceControlProvider({
        kind: "tanstack-source",
        pullRequest: {
          number: 42,
          title: "Synced fork PR",
          url,
          baseRefName: "main",
          headRefName: "refs/pull/42/head",
          state: "open",
          isCrossRepository: true,
          headRepositoryNameWithOwner: "fork/web",
          headRepositoryOwnerLogin: "fork",
        },
        repositoryCloneUrls: {
          "source.tanstack.com/acme/web": { url: sourceUrl, sshUrl: sourceUrl },
          "source.tanstack.com/fork/web": { url: sourceUrl, sshUrl: sourceUrl },
        },
      });
      const { manager } = yield* makeManager({
        providersByKind: { "tanstack-source": source.service },
      });
      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: url,
        mode: "worktree",
      });
      const head = (yield* runGit(result.worktreePath ?? repoDir, [
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      expect(head).toBe(expectedHead);
    }),
  );

  const setUpLocalCheckoutPullRequest = Effect.fnUntraced(function* (
    syncCheckoutWithPullHead = true,
    gitSpawnGate?: NonNullable<Parameters<typeof makeManager>[0]>["gitSpawnGate"],
  ) {
    const repoDir = yield* makeTempDir("t3code-git-manager-");
    yield* initRepo(repoDir);
    const remoteDir = yield* createBareRemote();
    yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
    yield* runGit(repoDir, ["checkout", "-b", "feature/pr-safe"]);
    NodeFS.writeFileSync(NodePath.join(repoDir, "pr.txt"), "first\n");
    yield* runGit(repoDir, ["add", "pr.txt"]);
    yield* runGit(repoDir, ["commit", "-m", "PR first"]);
    const firstCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    NodeFS.writeFileSync(NodePath.join(repoDir, "pr.txt"), "second\n");
    yield* runGit(repoDir, ["commit", "-am", "PR second"]);
    const pullHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
    yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/91/head"]);
    yield* runGit(repoDir, ["reset", "--hard", firstCommit]);
    const { manager, providerCalls } = yield* makeManager({
      ...(gitSpawnGate ? { gitSpawnGate } : {}),
      providerScenario: {
        pullRequest: {
          number: 91,
          title: "Safe checkout PR",
          url: "https://github.com/pingdotgg/codething-mvp/pull/91",
          baseRefName: "main",
          headRefName: "feature/pr-safe",
          state: "open",
          headSha: pullHead,
        },
        syncCheckoutWithPullHead,
      },
    });
    return { repoDir, manager, providerCalls, firstCommit, pullHead };
  });

  it.effect.each(["switch", "create-and-switch", "feature-branch", "commit"] as const)(
    "local PR checkout excludes a concurrent %s from a nested project with an alternate root",
    (operation) =>
      Effect.gen(function* () {
        const gate = {
          matches: (args: ReadonlyArray<string>) =>
            args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "HEAD^{commit}",
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest(false, gate);
        const nestedCwd = NodePath.join(repoDir, "nested-project");
        yield* makeDirectory(nestedCwd);
        const mainCommit = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);
        const registry = yield* Layer.build(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(VcsProjectConfig.layer),
            Layer.provide(VcsProcess.layer),
          ),
        );
        const handle = yield* Context.get(registry, VcsDriverRegistry.VcsDriverRegistry).resolve({
          cwd: repoDir,
        });
        const resolvedHandle = {
          ...handle,
          repository: { ...handle.repository, rootPath: `${handle.repository.rootPath}/.` },
        };
        const fileSystem = yield* FileSystem.FileSystem;
        const canonicalRoot = yield* fileSystem.realPath(resolvedHandle.repository.rootPath);
        const git = yield* GitVcsDriver.GitVcsDriver;
        const events: string[] = [];
        const workflows = yield* Effect.forEach([0, 1], () =>
          GitWorkflowService.make.pipe(
            Effect.provide(pullRequestServiceTestLayer()),
            // Cache the real filesystem result so startImmediately reaches lease acquisition.
            Effect.provideService(FileSystem.FileSystem, {
              ...fileSystem,
              realPath: (root) =>
                root === resolvedHandle.repository.rootPath
                  ? Effect.succeed(canonicalRoot)
                  : fileSystem.realPath(root),
            }),
            Effect.provideService(GitManager.GitManager, {
              ...manager,
              runStackedAction: (input, options) =>
                Effect.sync(() => {
                  events.push(input.featureBranch ? "feature-branch" : "commit");
                  NodeFS.writeFileSync(
                    NodePath.join(repoDir, "second-client.txt"),
                    "second client\n",
                  );
                }).pipe(Effect.andThen(manager.runStackedAction(input, options))),
            }),
            Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, {
              ...Context.get(registry, VcsDriverRegistry.VcsDriverRegistry),
              resolve: ({ cwd }) => Effect.succeed(cwd === repoDir ? handle : resolvedHandle),
            }),
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              switchRef: (input) =>
                Effect.sync(() => events.push("switch")).pipe(Effect.andThen(git.switchRef(input))),
              createRef: (input) =>
                Effect.sync(() => events.push("create-and-switch")).pipe(
                  Effect.andThen(git.createRef(input)),
                ),
            }),
          ),
        );
        const preparing = yield* Effect.forkChild(
          workflows[0]!.preparePullRequestThread({ cwd: repoDir, reference: "91", mode: "local" }),
        );
        yield* Deferred.await(gate.reached);
        const switching = yield* Effect.forkChild(
          operation === "switch"
            ? workflows[1]!.switchRef({ cwd: nestedCwd, refName: "main" })
            : operation === "create-and-switch"
              ? workflows[1]!.createRef({
                  cwd: nestedCwd,
                  refName: "second-client",
                  switchRef: true,
                })
              : workflows[1]!.runStackedAction({
                  cwd: nestedCwd,
                  actionId: `second-client-${operation}`,
                  action: "commit",
                  featureBranch: operation === "feature-branch",
                  commitMessage: "Second client commit",
                }),
          { startImmediately: true },
        );
        // Both independent server workflows have started, but the second cannot touch Git yet.
        expect(events).toEqual([]);
        yield* Deferred.succeed(gate.release, undefined);
        const prepared = yield* Fiber.join(preparing);
        const switched = yield* Fiber.join(switching);
        expect(events).toEqual([operation]);
        expect(prepared).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: true });
        expect((yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim()).toBe(mainCommit);
        const pullBranch = operation === "commit" ? "feature/pr-safe^" : "feature/pr-safe";
        expect((yield* runGit(repoDir, ["rev-parse", pullBranch])).stdout.trim()).toBe(pullHead);
        expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe(
          operation === "switch"
            ? "main"
            : operation === "commit"
              ? "feature/pr-safe"
              : "branch" in switched
                ? switched.branch.name
                : "second-client",
        );
        if ("commit" in switched) {
          expect(switched.commit.status).toBe("created");
          expect((yield* runGit(repoDir, ["rev-parse", "HEAD^"])).stdout.trim()).toBe(pullHead);
        }
      }),
  );

  it.effect("local PR checkout refuses and preserves tracked edits", () =>
    Effect.gen(function* () {
      const { repoDir, manager, providerCalls, firstCommit } =
        yield* setUpLocalCheckoutPullRequest();
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "my unsaved edit\n");
      const beforeStatus = (yield* runGit(repoDir, ["status", "--porcelain"])).stdout;

      const error = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "91",
        mode: "local",
      }).pipe(Effect.flip);

      expect(error.message).toContain("uncommitted changes");
      expect(NodeFS.readFileSync(NodePath.join(repoDir, "README.md"), "utf8")).toBe(
        "my unsaved edit\n",
      );
      expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout).toBe(beforeStatus);
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(firstCommit);
      expect(providerCalls.some((call) => call.operation === "checkoutChangeRequest")).toBe(false);
    }),
  );

  it.effect("local PR checkout refuses a diverged branch and keeps its extra commit", () =>
    Effect.gen(function* () {
      const { repoDir, manager, providerCalls } = yield* setUpLocalCheckoutPullRequest();
      NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
      yield* runGit(repoDir, ["add", "mine.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "My unpublished commit"]);
      const localCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["checkout", "main"]);

      const error = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "91",
        mode: "local",
      }).pipe(Effect.flip);

      // The host's fast-forward-only update fails rather than resetting the branch.
      expect(error.message).toContain("Host checkout failed");
      expect(providerCalls).toContainEqual({
        operation: "checkoutChangeRequest",
        reference: "91",
        force: false,
      });
      expect((yield* runGit(repoDir, ["rev-parse", "feature/pr-safe"])).stdout.trim()).toBe(
        localCommit,
      );
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localCommit);
      expect(NodeFS.readFileSync(NodePath.join(repoDir, "mine.txt"), "utf8")).toBe("mine\n");
    }),
  );

  it.effect.each([false, true])(
    "local PR checkout lands cleanly (existing branch: %s)",
    (existing) =>
      Effect.gen(function* () {
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest();
        yield* runGit(repoDir, ["checkout", "main"]);
        if (!existing) {
          yield* runGit(repoDir, ["branch", "-D", "feature/pr-safe"]);
        }
        NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "keep me\n");

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "91",
          mode: "local",
        });

        expect(result).toMatchObject({
          branch: "feature/pr-safe",
          worktreePath: null,
          isOnPullRequestHead: true,
        });
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
        expect(NodeFS.readFileSync(NodePath.join(repoDir, "untracked.txt"), "utf8")).toBe(
          "keep me\n",
        );
        expect(
          (yield* runGit(repoDir, ["config", "branch.feature/pr-safe.t3-pull-request"])).stdout,
        ).toBe("https://github.com/pingdotgg/codething-mvp/pull/91\n");
      }),
  );

  it.effect(
    "local PR checkout keeps a branch that is ahead and reports it is not on the head",
    () =>
      Effect.gen(function* () {
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest();
        yield* runGit(repoDir, ["reset", "--hard", pullHead]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
        yield* runGit(repoDir, ["add", "mine.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "My unpublished commit"]);
        const localCommit = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "91",
          mode: "local",
        });

        expect(result).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: false });
        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localCommit);
        expect(NodeFS.readFileSync(NodePath.join(repoDir, "mine.txt"), "utf8")).toBe("mine\n");
      }),
  );

  it.effect(
    "restores same-repository upstream tracking after local PR checkout without a remote ref",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-upstream"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "upstream.txt"), "upstream\n");
        yield* runGit(repoDir, ["add", "upstream.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local upstream PR branch"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-upstream"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-upstream"]);
        yield* runGit(repoDir, [
          "update-ref",
          "-d",
          "refs/remotes/origin/feature/pr-local-upstream",
        ]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 65,
              title: "Local upstream PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/65",
              baseRefName: "main",
              headRefName: "feature/pr-local-upstream",
              state: "open",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
              headRepositoryOwnerLogin: "pingdotgg",
            },
            repositoryCloneUrls: {
              "pingdotgg/codething-mvp": {
                url: remoteDir,
                sshUrl: remoteDir,
              },
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "65",
          mode: "local",
        });

        expect(result.worktreePath).toBeNull();
        expect(result.branch).toBe("feature/pr-local-upstream");
        expect(
          (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
        ).toBe("origin/feature/pr-local-upstream");
      }),
  );

  it.effect("prepares a worktree from the head branch when the host has no pull ref", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/no-pull-ref"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "head.txt"), "head\n");
      yield* runGit(repoDir, ["add", "head.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Head without a pull ref"]);
      yield* runGit(repoDir, ["push", "origin", "feature/no-pull-ref"]);
      const headSha = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/no-pull-ref"]);
      const remoteUrl = "https://dev.azure.com/org/project/_git/repo";
      yield* runGit(repoDir, ["remote", "set-url", "origin", remoteUrl]);
      yield* runGit(repoDir, ["config", `url.${remoteDir}.insteadOf`, remoteUrl]);

      const { manager: otherRepositoryManager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 79,
            title: "Another repository's PR",
            url: "https://dev.azure.com/org/project/_git/other/pullrequest/79",
            baseRefName: "main",
            headRefName: "feature/no-pull-ref",
            state: "open",
            isCrossRepository: false,
          },
        },
      });
      yield* Effect.flip(
        preparePullRequestThread(otherRepositoryManager, {
          cwd: repoDir,
          reference: "79",
          mode: "worktree",
        }),
      );
      const { manager: mergedManager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 77,
            title: "Merged PR",
            url: "https://dev.azure.com/org/project/_git/repo/pullrequest/77",
            baseRefName: "main",
            headRefName: "feature/no-pull-ref",
            state: "merged",
            isCrossRepository: false,
          },
        },
      });
      yield* Effect.flip(
        preparePullRequestThread(mergedManager, {
          cwd: repoDir,
          reference: "77",
          mode: "worktree",
        }),
      );
      const localBranches = (yield* runGit(repoDir, ["branch", "--list"])).stdout;
      expect(localBranches).not.toContain("feature/no-pull-ref");

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 78,
            title: "Azure DevOps PR",
            url: "https://dev.azure.com/org/project/_git/repo/pullrequest/78",
            baseRefName: "main",
            headRefName: "feature/no-pull-ref",
            state: "open",
            isCrossRepository: false,
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "78",
        mode: "worktree",
      });

      expect(result.branch).toBe("feature/no-pull-ref");
      const worktreeHead = (yield* runGit(result.worktreePath as string, [
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      expect(worktreeHead).toBe(headSha);
      const upstream = (yield* runGit(result.worktreePath as string, [
        "rev-parse",
        "--abbrev-ref",
        "@{upstream}",
      ])).stdout.trim();
      expect(upstream).toBe("origin/feature/no-pull-ref");
    }),
  );

  it.effect("preserves fork upstream tracking when preparing a worktree PR thread", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-fork"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "fork.txt"), "fork\n");
      yield* runGit(repoDir, ["add", "fork.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Fork PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "feature/pr-fork"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 81,
            title: "Fork PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/81",
            baseRefName: "main",
            headRefName: "feature/pr-fork",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/codething-mvp",
            headRepositoryOwnerLogin: "octocat",
          },
          repositoryCloneUrls: {
            "octocat/codething-mvp": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "81",
        mode: "worktree",
      });

      expect(result.worktreePath).not.toBeNull();
      const upstreamRef = (yield* runGit(result.worktreePath as string, [
        "rev-parse",
        "--abbrev-ref",
        "@{upstream}",
      ])).stdout.trim();
      expect(upstreamRef).toBe("fork-seed/feature/pr-fork");
      expect(upstreamRef.startsWith("origin/")).toBe(false);
      expect(
        (yield* runGit(result.worktreePath as string, [
          "config",
          "--get",
          "remote.fork-seed.url",
        ])).stdout.trim(),
      ).toBe(forkDir);
      expect(
        (yield* runGit(result.worktreePath as string, ["rev-parse", "HEAD"])).stdout.trim(),
      ).toBe((yield* runGit(repoDir, ["rev-parse", "fork-seed/feature/pr-fork"])).stdout.trim());
    }),
  );

  it.effect.each([
    { localBranch: "ahead", expectedHead: "local", isOnPullRequestHead: false },
    { localBranch: "behind", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "rewritten", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "rewritten-fetched", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "wrong-ref", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "stale-head", expectedHead: "local", isOnPullRequestHead: false },
    { localBranch: "settled-head", expectedHead: "local", isOnPullRequestHead: true },
    { localBranch: "settled-moved", expectedHead: "local", isOnPullRequestHead: false },
    { localBranch: "checkout-race", expectedHead: "pull request", isOnPullRequestHead: true },
  ] as const)(
    "moves an existing PR branch into a new worktree only when nothing is lost ($localBranch)",
    ({ localBranch, expectedHead, isOnPullRequestHead }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const settledHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-existing"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "existing.txt"), "pushed\n");
        yield* runGit(repoDir, ["add", "existing.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Pushed PR commit"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-existing"]);
        if (localBranch === "ahead") {
          NodeFS.writeFileSync(NodePath.join(repoDir, "mine.txt"), "mine\n");
          yield* runGit(repoDir, ["add", "mine.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "My unpublished commit"]);
        } else if (localBranch !== "settled-moved" && !localBranch.startsWith("rewritten")) {
          yield* runGit(repoDir, ["checkout", "-b", "author-push"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "authored.txt"), "authored\n");
          yield* runGit(repoDir, ["add", "authored.txt"]);
          yield* runGit(repoDir, ["commit", "-m", "New PR head commit"]);
          yield* runGit(repoDir, ["push", "origin", "author-push:feature/pr-existing"]);
        } else if (localBranch !== "settled-moved") {
          const staleHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
          yield* runGit(repoDir, ["checkout", "-b", "author-rewrite"]);
          NodeFS.writeFileSync(NodePath.join(repoDir, "existing.txt"), "rewritten\n");
          yield* runGit(repoDir, ["add", "existing.txt"]);
          yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten PR head"]);
          yield* runGit(repoDir, [
            "push",
            "--force",
            "origin",
            "author-rewrite:feature/pr-existing",
          ]);
          if (localBranch === "rewritten") {
            yield* runGit(repoDir, [
              "update-ref",
              "refs/remotes/origin/feature/pr-existing",
              staleHead,
            ]);
          }
        }
        const localHead = (yield* runGit(repoDir, [
          "rev-parse",
          "feature/pr-existing",
        ])).stdout.trim();
        const pullHead = (yield* runGit(repoDir, [
          "ls-remote",
          "origin",
          "refs/heads/feature/pr-existing",
        ])).stdout.split("\t")[0];
        yield* runGit(repoDir, ["checkout", "main"]);

        if (localBranch === "wrong-ref") {
          yield* runGit(repoDir, ["push", "origin", "main:refs/pull/88/head"]);
        }
        const gate = {
          matches: (args: ReadonlyArray<string>) =>
            args[0] === "fetch" &&
            args.some((arg) => arg.startsWith("+refs/heads/feature/pr-existing:")),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { manager } = yield* makeManager({
          ...(localBranch === "checkout-race" ? { gitSpawnGate: gate } : {}),
          providerScenario: {
            pullRequest: {
              number: 88,
              title: "Existing branch PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/88",
              baseRefName: "main",
              headRefName: "feature/pr-existing",
              state: localBranch.startsWith("settled") ? "merged" : "open",
              headSha:
                localBranch === "settled-moved"
                  ? settledHead
                  : localBranch.endsWith("-head")
                    ? localHead
                    : pullHead,
              isCrossRepository: false,
              headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
              headRepositoryOwnerLogin: "pingdotgg",
            },
            repositoryCloneUrls: {
              "pingdotgg/codething-mvp": { url: remoteDir, sshUrl: remoteDir },
            },
          },
        });

        const preparing = yield* Effect.forkChild(
          preparePullRequestThread(manager, {
            cwd: repoDir,
            reference: "88",
            mode: "worktree",
          }),
        );
        if (localBranch === "checkout-race") {
          yield* Deferred.await(gate.reached);
          const checkout = yield* runGit(repoDir, ["checkout", "feature/pr-existing"], true);
          yield* Deferred.succeed(gate.release, undefined);
          expect(checkout.exitCode).not.toBe(0);
          expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe("main");
        }
        const result = yield* Fiber.join(preparing);

        const head = expectedHead === "local" ? localHead : pullHead;
        expect((yield* runGit(repoDir, ["rev-parse", "feature/pr-existing"])).stdout.trim()).toBe(
          head,
        );
        expect(
          (yield* runGit(result.worktreePath as string, ["rev-parse", "HEAD"])).stdout.trim(),
        ).toBe(head);
        expect(result).toMatchObject({ branch: "feature/pr-existing", isOnPullRequestHead });
      }),
  );

  it.effect("moves a reused open PR worktree without a head ref to the updated head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-reused-stale"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "stale.txt"), "stale\n");
      yield* runGit(repoDir, ["add", "stale.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Reused stale PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-reused-stale"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-reused-stale-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-reused-stale"]);

      yield* runGit(repoDir, ["checkout", "-b", "author-push", "origin/feature/pr-reused-stale"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "authored.txt"), "authored\n");
      yield* runGit(repoDir, ["add", "authored.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "New PR head commit"]);
      yield* runGit(repoDir, ["push", "origin", "author-push:feature/pr-reused-stale"]);
      const updatedHead = (yield* runGit(repoDir, ["rev-parse", "author-push"])).stdout.trim();
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 84,
            title: "Reused stale PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/84",
            baseRefName: "main",
            headRefName: "feature/pr-reused-stale",
            state: "open",
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "84",
        mode: "worktree",
      });

      expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
        NodeFS.realpathSync.native(worktreePath),
      );
      expect(result.branch).toBe("feature/pr-reused-stale");
      expect(result.isOnPullRequestHead).toBe(true);
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(updatedHead);
    }),
  );

  it.effect("resets a clean reused PR worktree onto a force-pushed pull request head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-force-pushed"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "force-pushed.txt"), "first\n");
      yield* runGit(repoDir, ["add", "force-pushed.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Force-pushed PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-force-pushed"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-force-pushed-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-force-pushed"]);
      const staleHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

      yield* runGit(repoDir, ["checkout", "-b", "author-rewrite", "feature/pr-force-pushed"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "force-pushed.txt"), "rewritten\n");
      yield* runGit(repoDir, ["add", "force-pushed.txt"]);
      yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten PR head"]);
      yield* runGit(repoDir, [
        "push",
        "--force",
        "origin",
        "author-rewrite:feature/pr-force-pushed",
      ]);
      const rewrittenHead = (yield* runGit(repoDir, ["rev-parse", "author-rewrite"])).stdout.trim();
      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/origin/feature/pr-force-pushed",
        staleHead,
      ]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 86,
            title: "Force-pushed PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/86",
            baseRefName: "main",
            headRefName: "feature/pr-force-pushed",
            state: "open",
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "86",
        mode: "worktree",
      });

      expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
        NodeFS.realpathSync.native(worktreePath),
      );
      expect(result.isOnPullRequestHead).toBe(true);
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
        rewrittenHead,
      );
      expect(
        NodeFS.readFileSync(NodePath.join(worktreePath, "force-pushed.txt"), "utf8").replace(
          /\r\n/g,
          "\n",
        ),
      ).toBe("rewritten\n");
    }),
  );

  it.effect("keeps a reused PR worktree that carries its own commit off the rewritten head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-commit"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "local-commit.txt"), "first\n");
      yield* runGit(repoDir, ["add", "local-commit.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Local commit PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-commit"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-local-commit-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-local-commit"]);
      const upstreamHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

      yield* runGit(repoDir, ["checkout", "-b", "local-commit-rewrite", "feature/pr-local-commit"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "local-commit.txt"), "rewritten\n");
      yield* runGit(repoDir, ["add", "local-commit.txt"]);
      yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten local commit head"]);
      yield* runGit(repoDir, [
        "push",
        "--force",
        "origin",
        "local-commit-rewrite:feature/pr-local-commit",
      ]);
      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/origin/feature/pr-local-commit",
        upstreamHead,
      ]);
      yield* runGit(repoDir, ["checkout", "main"]);

      NodeFS.writeFileSync(NodePath.join(worktreePath, "thread-work.txt"), "thread work\n");
      yield* runGit(worktreePath, ["add", "thread-work.txt"]);
      yield* runGit(worktreePath, ["commit", "-m", "Work done in the reused worktree"]);
      const worktreeHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

      const setupCalls: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput[] = [];
      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 87,
            title: "Local commit PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/87",
            baseRefName: "main",
            headRefName: "feature/pr-local-commit",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: (setupInput) =>
            Effect.sync(() => {
              setupCalls.push(setupInput);
              return { status: "no-script" as const };
            }),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "87",
        mode: "worktree",
        threadId: asThreadId("thread-pr-local-commit"),
      });

      expect(result.isOnPullRequestHead).toBe(false);
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(worktreeHead);
      expect(NodeFS.existsSync(NodePath.join(worktreePath, "thread-work.txt"))).toBe(true);
      expect(setupCalls).toHaveLength(0);
    }),
  );

  it.effect("keeps a dirty reused PR worktree off the rewritten pull request head", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-dirty-worktree"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "dirty.txt"), "first\n");
      yield* runGit(repoDir, ["add", "dirty.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Dirty worktree PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-dirty-worktree"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-dirty-worktree-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-dirty-worktree"]);
      const staleHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

      yield* runGit(repoDir, ["checkout", "-b", "dirty-rewrite", "feature/pr-dirty-worktree"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "dirty.txt"), "rewritten\n");
      yield* runGit(repoDir, ["add", "dirty.txt"]);
      yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten dirty head"]);
      yield* runGit(repoDir, [
        "push",
        "--force",
        "origin",
        "dirty-rewrite:feature/pr-dirty-worktree",
      ]);
      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/origin/feature/pr-dirty-worktree",
        staleHead,
      ]);
      yield* runGit(repoDir, ["checkout", "main"]);

      NodeFS.writeFileSync(NodePath.join(worktreePath, "dirty.txt"), "uncommitted edit\n");

      const setupCalls: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput[] = [];
      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 89,
            title: "Dirty worktree PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/89",
            baseRefName: "main",
            headRefName: "feature/pr-dirty-worktree",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: (setupInput) =>
            Effect.sync(() => {
              setupCalls.push(setupInput);
              return { status: "no-script" as const };
            }),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "89",
        mode: "worktree",
        threadId: asThreadId("thread-pr-dirty-worktree"),
      });

      expect(result.isOnPullRequestHead).toBe(false);
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(staleHead);
      expect(NodeFS.readFileSync(NodePath.join(worktreePath, "dirty.txt"), "utf8")).toBe(
        "uncommitted edit\n",
      );
      expect(setupCalls).toHaveLength(0);
    }),
  );

  it.effect(
    "reuses an existing PR worktree without fetching directly into the checked-out branch",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const localBranch = "pr-pagination";
        yield* runGit(repoDir, ["branch", localBranch]);
        yield* runGit(repoDir, ["push", "origin", `${localBranch}:refs/pull/78/head`]);
        const worktreePath = NodePath.join(repoDir, "existing-pr");
        yield* runGit(repoDir, ["worktree", "add", worktreePath, localBranch]);
        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 78,
              title: "Paginated PR worktree",
              url: "https://github.com/pingdotgg/codething-mvp/pull/78",
              baseRefName: "main",
              headRefName: localBranch,
              state: "open",
              isCrossRepository: false,
            },
          },
        });

        // Fetching directly into this checked-out branch would fail with git exit 128.
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "78",
          mode: "worktree",
        });
        expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
          NodeFS.realpathSync.native(worktreePath),
        );
        expect(result.branch).toBe(localBranch);
        expect(result.isOnPullRequestHead).toBe(true);
        expect((yield* runGit(worktreePath, ["branch", "--show-current"])).stdout.trim()).toBe(
          localBranch,
        );
      }),
  );

  it.effect("refreshes a reused PR worktree without an upstream while another fetch runs", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-ref-only"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "ref-only.txt"), "ref only\n");
      yield* runGit(repoDir, ["add", "ref-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Pull ref only PR branch"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/90/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/pr-ref-only"]);

      let reopening = false;
      const gate = {
        matches: (args: ReadonlyArray<string>) =>
          reopening && args[0] === "fetch" && args.some((arg) => arg.includes("refs/pull/90/head")),
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({
        gitSpawnGate: gate,
        providerScenario: {
          pullRequest: {
            number: 90,
            title: "Pull ref only PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/90",
            baseRefName: "main",
            headRefName: "feature/pr-ref-only",
            state: "open",
          },
        },
      });

      const created = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "90",
        mode: "worktree",
      });
      const worktreePath = created.worktreePath as string;
      expect(
        (yield* runGit(worktreePath, ["rev-parse", "--abbrev-ref", "@{upstream}"], true)).exitCode,
      ).not.toBe(0);

      yield* runGit(repoDir, ["fetch", "origin", "refs/pull/90/head"]);
      yield* runGit(repoDir, ["checkout", "-b", "ref-only-author", "FETCH_HEAD"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "ref-only.txt"), "ref only again\n");
      yield* runGit(repoDir, ["add", "ref-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "New pull ref head"]);
      yield* runGit(repoDir, ["push", "origin", "ref-only-author:refs/pull/90/head"]);
      const updatedHead = (yield* runGit(repoDir, ["rev-parse", "ref-only-author"])).stdout.trim();
      NodeFS.writeFileSync(NodePath.join(repoDir, "ref-only.txt"), "changes from PR 91\n");
      yield* runGit(repoDir, ["commit", "-am", "Another pull request"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/91/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      reopening = true;
      const preparing = yield* Effect.forkChild(
        preparePullRequestThread(manager, { cwd: repoDir, reference: "90", mode: "worktree" }),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(worktreePath, ["fetch", "origin", "refs/pull/91/head"]);
      yield* Deferred.succeed(gate.release, undefined);
      const result = yield* Fiber.join(preparing);

      expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
        NodeFS.realpathSync.native(worktreePath),
      );
      expect(result.isOnPullRequestHead).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(worktreePath, "ref-only.txt"), "utf8")).toBe(
        "ref only again\n",
      );
      expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(updatedHead);
    }),
  );

  it.effect("creates a merge request worktree from the host's own head ref", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/mr-ref-only"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "mr.txt"), "merge request\n");
      yield* runGit(repoDir, ["add", "mr.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Merge request ref only"]);
      const head = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/merge-requests/93/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/mr-ref-only"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          kind: "gitlab",
          pullRequest: {
            number: 93,
            title: "Merge request ref only",
            url: "https://gitlab.com/pingdotgg/codething-mvp/-/merge_requests/93",
            baseRefName: "main",
            headRefName: "feature/mr-ref-only",
            state: "open",
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "93",
        mode: "worktree",
      });

      expect(result.isOnPullRequestHead).toBe(true);
      expect(
        (yield* runGit(result.worktreePath as string, ["rev-parse", "HEAD"])).stdout.trim(),
      ).toBe(head);
    }),
  );

  it.effect("opens a fork PR in its own worktree when another worktree holds its head name", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "fork-main-collision"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "contributor.txt"), "contributor\n");
      yield* runGit(repoDir, ["add", "contributor.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Contributor commit on the fork main"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "fork-main-collision:main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/root-work", "main"]);
      const mainWorktreePath = NodePath.join(
        repoDir,
        "..",
        `local-main-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", mainWorktreePath, "main"]);
      const localMainBefore = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
      const contributorHead = (yield* runGit(repoDir, [
        "rev-parse",
        "fork-main-collision",
      ])).stdout.trim();

      const setupCalls: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput[] = [];
      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 94,
            title: "Fork main collision PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/94",
            baseRefName: "main",
            headRefName: "main",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/codething-mvp",
            headRepositoryOwnerLogin: "octocat",
          },
          repositoryCloneUrls: {
            "octocat/codething-mvp": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
        setupScriptRunner: {
          runForThread: (setupInput) =>
            Effect.sync(() => {
              setupCalls.push(setupInput);
              return { status: "no-script" as const };
            }),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "94",
        mode: "worktree",
        threadId: asThreadId("thread-pr-fork-main-collision"),
      });

      expect((yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim()).toBe(localMainBefore);
      expect((yield* runGit(mainWorktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
        localMainBefore,
      );
      expect(NodeFS.existsSync(NodePath.join(mainWorktreePath, "contributor.txt"))).toBe(false);
      expect(
        (yield* runGit(mainWorktreePath, [
          "rev-parse",
          "--abbrev-ref",
          "@{upstream}",
        ])).stdout.trim(),
      ).toBe("origin/main");
      expect((yield* runGit(mainWorktreePath, ["branch", "--show-current"])).stdout.trim()).toBe(
        "main",
      );
      expect(result.branch).toBe("t3code/pr-94/main");
      expect(result.worktreePath).not.toBeNull();
      const prWorktreePath = result.worktreePath ?? "";
      expect(NodeFS.realpathSync.native(prWorktreePath)).not.toBe(
        NodeFS.realpathSync.native(mainWorktreePath),
      );
      expect((yield* runGit(prWorktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
        contributorHead,
      );
      expect(result.isOnPullRequestHead).toBe(true);
      expect(setupCalls).toHaveLength(1);

      yield* (yield* GitVcsDriver.GitVcsDriver).pullCurrentBranch(mainWorktreePath);
      expect((yield* runGit(mainWorktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
        localMainBefore,
      );
    }),
  );

  it.effect("reuses an existing PR worktree and restores fork upstream tracking", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-reused-fork"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "reused-fork.txt"), "reused fork\n");
      yield* runGit(repoDir, ["add", "reused-fork.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Reused fork PR branch"]);
      yield* runGit(repoDir, ["push", "-u", "fork-seed", "feature/pr-reused-fork"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-reused-fork-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, [
        "worktree",
        "add",
        "-b",
        "t3code/pr-83/feature/pr-reused-fork",
        worktreePath,
        "feature/pr-reused-fork",
      ]);
      yield* runGit(worktreePath, ["branch", "--unset-upstream"], true);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 83,
            title: "Reused Fork PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/83",
            baseRefName: "main",
            headRefName: "feature/pr-reused-fork",
            state: "open",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/codething-mvp",
            headRepositoryOwnerLogin: "octocat",
          },
          repositoryCloneUrls: {
            "octocat/codething-mvp": {
              url: forkDir,
              sshUrl: forkDir,
            },
          },
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "83",
        mode: "worktree",
      });

      expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
        NodeFS.realpathSync.native(worktreePath),
      );
      expect(result.branch).toBe("t3code/pr-83/feature/pr-reused-fork");
      expect((yield* runGit(worktreePath, ["branch", "--show-current"])).stdout.trim()).toBe(
        result.branch,
      );
      expect(
        (yield* runGit(worktreePath, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
      ).toBe("fork-seed/feature/pr-reused-fork");
    }),
  );

  it.effect("rejects worktree prep when the PR head branch is checked out in the main repo", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-root-only"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 79,
            title: "Root-only PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/79",
            baseRefName: "main",
            headRefName: "feature/pr-root-only",
            state: "open",
          },
        },
      });

      const errorMessage = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "79",
        mode: "worktree",
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      expect(errorMessage).toContain("already checked out in the main repo");
    }),
  );

  it.effect("create_pr preserves dirty work on an already pushed branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-only-follow-up"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "pr-only.txt"), "pr only\n");
      yield* runGit(repoDir, ["add", "pr-only.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "PR only branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-only-follow-up"]);
      const headBefore = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout;
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "staged readme\n");
      yield* runGit(repoDir, ["add", "README.md"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "pr-only.txt"), "unstaged feature work\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "untracked.txt"), "untracked work\n");
      const statusBefore = (yield* runGit(repoDir, ["status", "--porcelain"])).stdout;
      const stagedBefore = (yield* runGit(repoDir, ["diff", "--cached"])).stdout;
      let generatedContent: TextGeneration.PrContentGenerationInput | undefined;

      const { manager } = yield* makeManager({
        textGeneration: {
          generatePrContent: (input) => {
            generatedContent = input;
            return Effect.succeed({ title: "PR only branch", body: "Committed feature work" });
          },
        },
        providerScenario: {
          prListSequence: [
            [],
            [
              {
                number: 201,
                title: "PR only branch",
                url: "https://github.com/pingdotgg/codething-mvp/pull/201",
                baseRefName: "main",
                headRefName: "feature/pr-only-follow-up",
                state: "open",
                isCrossRepository: false,
              },
            ],
          ],
        },
      });
      const events: GitActionProgressEvent[] = [];

      const result = yield* runStackedAction(
        manager,
        {
          cwd: repoDir,
          action: "create_pr",
        },
        {
          actionId: "action-pr-only",
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
          },
        },
      );

      expect(result.commit.status).toBe("skipped_not_requested");
      expect(result.push.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("created");
      expect(generatedContent?.diffPatch).toContain("+pr only");
      expect(generatedContent?.diffPatch).not.toContain("staged readme");
      expect(generatedContent?.diffPatch).not.toContain("unstaged feature work");
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
      expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout).toBe(statusBefore);
      expect((yield* runGit(repoDir, ["diff", "--cached"])).stdout).toBe(stagedBefore);
      expect(
        events.filter(
          (event): event is Extract<GitActionProgressEvent, { kind: "phase_started" }> =>
            event.kind === "phase_started",
        ),
      ).toEqual([
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Preparing PR...",
        }),
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Generating PR content...",
        }),
        expect.objectContaining({
          kind: "phase_started",
          phase: "pr",
          label: "Creating pull request...",
        }),
      ]);
    }),
  );
});

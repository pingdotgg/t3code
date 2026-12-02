import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import {
  type PullRequestActionInput,
  type PullRequestDetail,
  PullRequestOperationError,
  SourceControlProviderKind,
} from "@t3tools/contracts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";
import type {
  ChangeRequest,
  GitActionProgressEvent,
  GitPreparePullRequestThreadInput,
  ModelSelection,
  ServerProvider,
} from "@t3tools/contracts";

import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  GitCommandError,
  MessageId,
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
} from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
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
  /** The kind the fake host reports itself as. */
  kind?: string;
  /** False for a host that opens every change request ready for review. */
  createsDraftChangeRequests?: boolean;
  /** The companion repository of a host with private change requests. */
  privateRemote?: { readonly url: string; readonly repository: string };
  /** Runs as the host names its companion: after the early look at the hooks, before the push. */
  onPrivateRemote?: () => void;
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
  failCause?: unknown;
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
    }
  | { readonly operation: "getChangeRequest"; readonly reference: string }
  | {
      readonly operation: "checkoutChangeRequest";
      readonly reference: string;
      readonly force: boolean;
    }
  | { readonly operation: "getRepositoryCloneUrls"; readonly repository: string }
  | { readonly operation: "getDefaultBranch" };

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

function configureRemote(
  cwd: string,
  remoteName: string,
  remotePath: string,
  fetchNamespace: string,
): Effect.Effect<void, GitCommandError, GitVcsDriver.GitVcsDriver> {
  return Effect.gen(function* () {
    yield* runGit(cwd, ["config", `remote.${remoteName}.url`, remotePath]);
    yield* runGit(cwd, [
      "config",
      "--replace-all",
      `remote.${remoteName}.fetch`,
      `+refs/heads/*:refs/remotes/${fetchNamespace}/*`,
    ]);
  });
}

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
              cause: scenario.failCause,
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
            privateChangeRequestRemote: () =>
              Effect.sync(() => {
                scenario.onPrivateRemote?.();
                return scenario.privateRemote!;
              }),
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
    action: "commit" | "push" | "create_pr" | "commit_push" | "commit_push_pr";
    actionId?: string;
    commitMessage?: string;
    featureBranch?: boolean;
    expectedBranch?: string;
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
  providerScenario?: FakeProviderScenario;
  pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  sourceControlProvider?: SourceControlProvider["Service"];
  textGeneration?: Partial<FakeGitTextGeneration>;
  providers?: ReadonlyArray<ServerProvider>;
  serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  setupScriptRunner?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"];
  gitConfigReads?: string[];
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
    ProjectionStore.ProjectionStoreV2 | ProjectStore.ProjectStoreV2 | SqlClient.SqlClient
  >;
}) {
  const { service: fakeProvider, calls: providerCalls } = createFakeSourceControlProvider(
    input?.providerScenario,
  );
  const textGeneration = createTextGeneration(input?.textGeneration);
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-git-manager-test-",
  });

  const layerServerSettings = ServerSettings.ServerSettingsService.layerTest(input?.serverSettings);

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
  const defaultBranchRead = input?.defaultBranchRead
    ? Deferred.succeed(input.defaultBranchRead, undefined)
    : Effect.void;
  const watchGitReads = input?.gitConfigReads || input?.defaultBranchRead;
  const gitVcsDriver = watchGitReads
    ? Layer.effect(
        GitVcsDriver.GitVcsDriver,
        GitVcsDriver.make.pipe(
          Effect.map((service) =>
            GitVcsDriver.GitVcsDriver.of({
              ...service,
              resolveDefaultBranchName: (cwd, remote) =>
                service.resolveDefaultBranchName(cwd, remote).pipe(Effect.tap(defaultBranchRead)),
              readConfigValue: (cwd, key) =>
                Effect.sync(() => input?.gitConfigReads?.push(key)).pipe(
                  Effect.andThen(service.readConfigValue(cwd, key)),
                ),
            }),
          ),
        ),
      )
    : GitVcsDriver.layer;
  const layerVcsDriver = (watchesGitSpawns ? Layer.fresh(gitVcsDriver) : gitVcsDriver).pipe(
    Layer.provide(layerGitDriverSpawner),
    Layer.provideMerge(VcsProcess.layer),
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
          get: () => Effect.succeed(provider),
          resolveHandle: () => Effect.succeed({ provider, context: null }),
          resolve: () => Effect.succeed(provider),
          discover: Effect.succeed([]),
        }),
      ),
    ),
  );

  const layerManager = Layer.mergeAll(
    Layer.succeed(TextGeneration.TextGeneration, textGeneration),
    Layer.mock(PullRequestService.PullRequestService)(input?.pullRequests ?? {}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input?.providers ?? []),
    }),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      input?.setupScriptRunner ?? {
        runForThread: () => Effect.succeed({ status: "no-script" as const }),
      },
    ),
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
                Layer.provide(Layer.succeed(GitManager.GitManager, manager)),
                Layer.provide(
                  VcsDriverRegistry.layer.pipe(
                    Layer.provide(VcsProjectConfig.layer),
                    Layer.provide(VcsProcess.layer),
                  ),
                ),
              ),
            ),
            Layer.provide(
              Layer.mock(BackgroundPolicy.BackgroundPolicy)({
                shouldRunScopeWork: () => Effect.succeed(true),
              }),
            ),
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

  it.effect("status reads a remote's first URL when it has a second push URL", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/mirrored"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/mirrored"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
        remoteDir,
      );
      // `git remote set-url --add`: Git fetches from the first URL and also pushes to this one.
      yield* runGit(repoDir, [
        "config",
        "--add",
        "remote.origin.url",
        "git@gitlab.com:mirror-owner/codething-mvp.git",
      ]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 16,
                title: "Mirrored branch",
                url: "https://github.com/pingdotgg/codething-mvp/pull/16",
                baseRefName: "main",
                headRefName: "feature/mirrored",
                isCrossRepository: false,
                headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
                headRepositoryOwnerLogin: "pingdotgg",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.sourceControlProvider?.kind).toBe("github");
      expect(status.pr?.number).toBe(16);
    }),
  );

  it.effect("status reports the latest of a branch's closed and merged PRs", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-lowercase-state"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/status-lowercase-state"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 16,
                title: "Closed PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/16",
                baseRefName: "main",
                headRefName: "feature/status-lowercase-state",
                state: "closed",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
              {
                number: 17,
                title: "Merged PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/17",
                baseRefName: "main",
                headRefName: "feature/status-lowercase-state",
                state: "merged",
                updatedAt: "2026-01-02T00:00:00.000Z",
              },
            ],
          ],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr).toEqual({
        number: 17,
        title: "Merged PR",
        url: "https://github.com/pingdotgg/codething-mvp/pull/17",
        baseRef: "main",
        headRef: "feature/status-lowercase-state",
        state: "merged",
        updatedAt: "2026-01-02T00:00:00.000Z",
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

  it.effect("status of a repository without remotes runs no remote, provider or PR lookups", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/local-only"]);
      const gitCommands: string[] = [];
      const { manager } = yield* makeManager({ gitCommands });

      const local = yield* manager.localStatus({ cwd: repoDir });
      const remote = yield* manager.remoteStatus({ cwd: repoDir });

      expect(local.hasPrimaryRemote).toBe(false);
      expect(local.sourceControlProvider).toBeUndefined();
      expect(remote?.pr ?? null).toBeNull();
      // Once git reports no remotes, remote URLs, branch remotes and remote refs cannot exist.
      expect(
        gitCommands.filter((args) =>
          /remote get-url|remote\.[^ ]+\.url|branch\.[^ ]+\.remote|refs\/remotes/.test(args),
        ),
      ).toEqual([]);

      // A remote added outside T3 Code shows on the next read.
      yield* runGit(repoDir, [
        "remote",
        "add",
        "origin",
        "https://github.com/pingdotgg/codething-mvp.git",
      ]);
      yield* TestClock.adjust("2 seconds");
      const afterRemote = yield* manager.localStatus({ cwd: repoDir });
      expect(afterRemote.hasPrimaryRemote).toBe(true);
      expect(afterRemote.sourceControlProvider?.kind).toBe("github");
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

  it.effect("branch PR lookup notifies linked threads when draft status changes", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/draft-status"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/draft-status"]);
      const drafts = [false, true, true, false, false, true];
      const pullRequest: FakeChangeRequest = {
        number: 1,
        title: "Draft status",
        url: "https://github.com/pingdotgg/codething-mvp/pull/1",
        baseRefName: "main",
        headRefName: "feature/draft-status",
        state: "open",
      };
      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            ...drafts.map((isDraft) => [{ ...pullRequest, isDraft }]),
            [
              {
                ...pullRequest,
                number: 2,
                url: "https://github.com/pingdotgg/codething-mvp/pull/2",
                state: "merged",
              },
            ],
          ],
        },
      });
      const changes = yield* manager.subscribePullRequestStateChanges;
      for (const isDraft of drafts) {
        const pr = yield* manager.branchPullRequest(
          { cwd: repoDir, branch: "feature/draft-status" },
          { refresh: true },
        );
        expect(pr?.isDraft === true).toBe(isDraft);
      }
      // A different PR ends collection without waiting on a background stream consumer.
      yield* manager.branchPullRequest(
        { cwd: repoDir, branch: "feature/draft-status" },
        { refresh: true },
      );
      const events = yield* Stream.runCollect(
        changes.pipe(Stream.takeUntil((event) => event.number === 2, { excludeLast: true })),
      );
      expect(events).toEqual([
        { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
        { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
        { host: "github.com", repository: "pingdotgg/codething-mvp", number: 1 },
      ]);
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

  it.effect("branch PR lookup uses the default branch from a non-origin remote", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "upstream", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "upstream", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "develop"]);
      yield* runGit(repoDir, ["push", "-u", "upstream", "develop"]);
      yield* runGit(remoteDir, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
      yield* runGit(repoDir, ["remote", "set-head", "upstream", "develop"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [
            [
              {
                number: 221,
                title: "Merged main PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/221",
                baseRefName: "develop",
                headRefName: "main",
                state: "merged",
                mergedAt: "2026-04-07T15:00:00Z",
                updatedAt: "2026-04-08T15:00:00Z",
              },
            ],
          ],
        },
      });

      const pullRequest = yield* manager.branchPullRequest({ cwd: repoDir, branch: "main" });

      expect(pullRequest).toMatchObject({
        state: "merged",
        closedAt: null,
        mergedAt: "2026-04-07T15:00:00Z",
        updatedAt: "2026-04-08T15:00:00.000Z",
      });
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

      // A matching prefix on another remote is not a second copy of the branch.
      yield* runGit(repoDir, ["remote", "add", "team/fork", remoteDir]);
      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/team/fork/feature/deleted-local-branch/child",
        "HEAD",
      ]);
      const gitCommands: string[] = [];
      const { manager, providerCalls } = yield* makeManager({
        gitCommands,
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
      expect(gitCommands).toContain(
        "for-each-ref --format=%(refname) refs/remotes/origin/feature/deleted-local-branch refs/remotes/team/fork/feature/deleted-local-branch",
      );
      expect(listedSelectors(providerCalls).includes("feature/deleted-local-branch")).toBe(true);
    }),
  );

  it.effect("branch PR lookup recovers a deleted fork branch from its remote-tracking ref", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* configureRemote(repoDir, "team/fork", forkDir, "team/fork");
      yield* runGit(repoDir, ["checkout", "-b", "feature/deleted-fork-branch"]);
      yield* runGit(repoDir, ["push", "-u", "team/fork", "feature/deleted-fork-branch"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/deleted-fork-branch"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "team/fork",
        "git@github.com:contributor/codething-mvp.git",
        forkDir,
      );

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            "feature/deleted-fork-branch": [
              {
                number: 218,
                title: "Deleted fork branch PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/218",
                baseRefName: "main",
                headRefName: "feature/deleted-fork-branch",
                state: "merged",
                updatedAt: "2026-04-05T15:00:00Z",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "contributor/codething-mvp",
                headRepositoryOwnerLogin: "contributor",
              },
            ],
          },
        },
      });

      const pullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/deleted-fork-branch",
      });

      expect(pullRequest).toMatchObject({
        state: "merged",
        closedAt: null,
        mergedAt: null,
        updatedAt: "2026-04-05T15:00:00.000Z",
      });
      expect(
        listed(providerCalls).some(
          (call) => call.headSelector === "feature/deleted-fork-branch" && call.state === "all",
        ),
      ).toBe(true);
      expect(
        listedSelectors(providerCalls).some((selector) => selector.startsWith("contributor:")),
      ).toBe(false);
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

  it.effect("branch PR lookup rejects ambiguous deleted-branch remote refs", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/ambiguous-remote"]);
      yield* runGit(repoDir, ["push", "origin", "feature/ambiguous-remote"]);
      yield* runGit(repoDir, ["push", "fork", "feature/ambiguous-remote"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "feature/ambiguous-remote"]);
      const { manager, providerCalls } = yield* makeManager();

      const error = yield* manager
        .branchPullRequest({ cwd: repoDir, branch: "feature/ambiguous-remote" })
        .pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "GitManagerError",
        detail: "Multiple remotes track feature/ambiguous-remote. Its pull request is ambiguous.",
      });
      expect(providerCalls).toHaveLength(0);
    }),
  );

  it.effect("finds a fork PR for a branch pushed without an upstream", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream-fork"]);
      yield* runGit(repoDir, ["push", "fork", "feature/no-upstream-fork"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:contributor/codething-mvp.git",
        forkDir,
      );

      const providerScenario: FakeProviderScenario = {
        prListByHeadSelector: {
          "feature/no-upstream-fork": [
            {
              number: 40,
              title: "Another fork's PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/40",
              baseRefName: "main",
              headRefName: "feature/no-upstream-fork",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "someone-else/codething-mvp",
              headRepositoryOwnerLogin: "someone-else",
            },
            {
              number: 41,
              title: "Our fork's PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/41",
              baseRefName: "main",
              headRefName: "feature/no-upstream-fork",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "contributor/codething-mvp",
              headRepositoryOwnerLogin: "contributor",
            },
          ],
        },
      };
      const { manager } = yield* makeManager({ providerScenario });

      const pullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/no-upstream-fork",
      });
      expect(pullRequest?.number).toBe(41);
      expect((yield* manager.status({ cwd: repoDir })).pr?.number).toBe(41);

      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Continue feature"]);
      const localHead = yield* runGit(repoDir, ["rev-parse", "HEAD"]);
      const pushedHead = yield* runGit(repoDir, [
        "rev-parse",
        "refs/remotes/fork/feature/no-upstream-fork",
      ]);
      expect(localHead.stdout.trim()).not.toBe(pushedHead.stdout.trim());
      const { manager: aheadManager } = yield* makeManager({ providerScenario });
      expect(
        (yield* aheadManager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/no-upstream-fork",
        }))?.number,
      ).toBe(41);
      expect((yield* aheadManager.status({ cwd: repoDir })).pr?.number).toBe(41);

      yield* runGit(repoDir, ["config", "branch.feature/no-upstream-fork.remote", "origin"]);
      const upstream = yield* runGit(repoDir, [
        "for-each-ref",
        "--format=%(upstream:short)",
        "refs/heads/feature/no-upstream-fork",
      ]);
      expect(upstream.stdout.trim()).toBe("");
      const { manager: staleRemoteManager } = yield* makeManager({ providerScenario });
      expect(
        (yield* staleRemoteManager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/no-upstream-fork",
        }))?.number,
      ).toBe(41);

      yield* runGit(repoDir, ["config", "--unset", "branch.feature/no-upstream-fork.remote"]);
      yield* runGit(repoDir, ["checkout", "-b", "diverged-push", "main"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Rewrite fork head"]);
      yield* runGit(repoDir, [
        "push",
        "--force",
        "fork",
        "HEAD:refs/heads/feature/no-upstream-fork",
      ]);
      yield* runGit(repoDir, ["checkout", "feature/no-upstream-fork"]);
      const { manager: divergedManager } = yield* makeManager({ providerScenario });
      expect(
        yield* divergedManager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/no-upstream-fork",
        }),
      ).toBeNull();
    }),
  );

  it.effect("prefers an exact fork ref but does not guess between equal refs", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const firstForkDir = yield* createBareRemote();
      const secondForkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "first-fork", firstForkDir]);
      yield* runGit(repoDir, ["remote", "add", "second-fork", secondForkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/ambiguous-fork"]);
      yield* runGit(repoDir, ["push", "first-fork", "feature/ambiguous-fork"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "first-fork",
        "git@github.com:contributor/codething-mvp.git",
        firstForkDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "second-fork",
        "git@github.com:someone-else/codething-mvp.git",
        secondForkDir,
      );

      const providerScenario: FakeProviderScenario = {
        prListByHeadSelector: {
          "feature/ambiguous-fork": [
            {
              number: 41,
              title: "One fork's PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/41",
              baseRefName: "main",
              headRefName: "feature/ambiguous-fork",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "contributor/codething-mvp",
              headRepositoryOwnerLogin: "contributor",
            },
          ],
        },
      };
      const { manager: singleRemoteManager } = yield* makeManager({ providerScenario });
      expect(
        (yield* singleRemoteManager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/ambiguous-fork",
        }))?.number,
      ).toBe(41);

      yield* runGit(repoDir, ["push", "second-fork", "feature/ambiguous-fork"]);
      const { manager } = yield* makeManager({ providerScenario });
      expect(
        yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/ambiguous-fork" }),
      ).toBeNull();

      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Continue feature"]);
      yield* runGit(repoDir, ["push", "first-fork", "feature/ambiguous-fork"]);
      const { manager: exactManager } = yield* makeManager({ providerScenario });
      expect(
        (yield* exactManager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/ambiguous-fork",
        }))?.number,
      ).toBe(41);
    }),
  );

  it.effect("does not guess a fork when an ancestry probe fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/failed-probe"]);
      yield* runGit(repoDir, ["push", "fork", "feature/failed-probe"]);
      yield* runGit(repoDir, ["push", "origin", "feature/failed-probe"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Local work"]);
      const treeOid = (yield* runGit(repoDir, ["rev-parse", "HEAD^{tree}"])).stdout.trim();
      yield* runGit(repoDir, ["update-ref", "refs/remotes/origin/feature/failed-probe", treeOid]);
      const forkProbe = yield* runGit(
        repoDir,
        ["merge-base", "--is-ancestor", "refs/remotes/fork/feature/failed-probe", "HEAD"],
        true,
      );
      expect(forkProbe.exitCode).toBe(0);
      const originProbe = yield* runGit(
        repoDir,
        ["merge-base", "--is-ancestor", "refs/remotes/origin/feature/failed-probe", "HEAD"],
        true,
      );
      expect(originProbe.exitCode).not.toBe(0);
      expect(originProbe.exitCode).not.toBe(1);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:contributor/codething-mvp.git",
        forkDir,
      );

      const providerScenario: FakeProviderScenario = {
        prListByHeadSelector: {
          "feature/failed-probe": [
            {
              number: 43,
              title: "Failed probe PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/43",
              baseRefName: "main",
              headRefName: "feature/failed-probe",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "contributor/codething-mvp",
              headRepositoryOwnerLogin: "contributor",
            },
          ],
        },
      };
      const { manager } = yield* makeManager({ providerScenario });
      expect(
        yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/failed-probe" }),
      ).toBeNull();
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
                held = {
                  state: "open",
                  headBranch: "feature",
                  headSha: hostHead,
                  observedAt,
                } as unknown as PullRequestDetail;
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

  it.effect("finds a fork PR when the remote name contains a slash", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "team/fork", forkDir]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/slash-remote"]);
      yield* runGit(repoDir, ["push", "team/fork", "feature/slash-remote"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "git@github.com:pingdotgg/codething-mvp.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "team/fork",
        "git@github.com:contributor/codething-mvp.git",
        forkDir,
      );

      const { manager } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            "feature/slash-remote": [
              {
                number: 42,
                title: "Slash remote PR",
                url: "https://github.com/pingdotgg/codething-mvp/pull/42",
                baseRefName: "main",
                headRefName: "feature/slash-remote",
                state: "open",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "contributor/codething-mvp",
                headRepositoryOwnerLogin: "contributor",
              },
            ],
          },
        },
      });

      expect(
        (yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/slash-remote" }))
          ?.number,
      ).toBe(42);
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

  it.effect(
    "branch PR lookup reads remotes, branch remote config, and remote URLs at most once per lookup",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "https://github.com/pingdotgg/t3code.git",
          remoteDir,
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature/no-upstream"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "feature.txt"), "local work\n");
        yield* runGit(repoDir, ["add", "feature.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local work"]);

        const gitCommands: string[] = [];
        const { manager, providerCalls } = yield* makeManager({
          gitCommands,
          providerScenario: {
            prListByHeadSelector: {
              "feature/no-upstream": [
                {
                  number: 409,
                  title: "Fork PR",
                  url: "https://github.com/pingdotgg/t3code/pull/409",
                  baseRefName: "main",
                  headRefName: "feature/no-upstream",
                  state: "open",
                  headRepositoryNameWithOwner: "contributor/t3code",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
              "feature/fork-no-upstream": [
                {
                  number: 410,
                  title: "Warm fork PR",
                  url: "https://github.com/pingdotgg/t3code/pull/410",
                  baseRefName: "main",
                  headRefName: "feature/fork-no-upstream",
                  state: "open",
                  headRepositoryNameWithOwner: "contributor/t3code",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
            },
          },
        });

        const countMatching = (predicate: (cmd: string) => boolean) =>
          gitCommands.filter(predicate).length;

        const unpublished = yield* manager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/no-upstream",
        });
        expect(unpublished).toBeNull();
        expect(listed(providerCalls)).toHaveLength(0);
        expect(countMatching((cmd) => cmd === "remote")).toBe(1);
        expect(
          countMatching((cmd) => cmd === "config --get branch.feature/no-upstream.remote"),
        ).toBe(1);
        expect(countMatching((cmd) => cmd === "config -z --get-all remote.origin.url")).toBe(1);
        expect(gitCommands.length).toBeLessThanOrEqual(9);

        // Unpublished refresh lookup does not query the provider, so it keeps the 9-git budget.
        gitCommands.length = 0;
        expect(
          yield* manager.branchPullRequest(
            { cwd: repoDir, branch: "feature/no-upstream" },
            { refresh: true },
          ),
        ).toBeNull();
        expect(countMatching((cmd) => cmd === "remote")).toBe(1);
        expect(
          countMatching((cmd) => cmd === "config --get branch.feature/no-upstream.remote"),
        ).toBe(1);
        expect(countMatching((cmd) => cmd === "config -z --get-all remote.origin.url")).toBe(1);
        expect(gitCommands.length).toBeLessThanOrEqual(9);

        // External remote added while remembered remotes TTL (<5m) is still warm must still be seen
        // by the loader on a default (!freshGitState) lookup for another branch, with one git remote.
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "fork",
          "https://github.com/contributor/t3code.git",
          forkDir,
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature/fork-no-upstream"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "fork-only.txt"), "fork work\n");
        yield* runGit(repoDir, ["add", "fork-only.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fork work"]);
        yield* runGit(repoDir, ["push", "fork", "feature/fork-no-upstream"]);
        yield* TestClock.adjust("2 minutes");
        gitCommands.length = 0;

        const warmForkPr = yield* manager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/fork-no-upstream",
        });
        expect(warmForkPr?.number).toBe(410);
        expect(countMatching((cmd) => cmd === "remote")).toBe(1);
        expect(
          countMatching((cmd) => cmd === "config --get branch.feature/fork-no-upstream.remote"),
        ).toBe(1);
        expect(countMatching((cmd) => cmd === "config -z --get-all remote.origin.url")).toBe(1);
        // Fork URL is cold in the TTL map, so post-provider identity re-reads it to catch repoints.
        expect(countMatching((cmd) => cmd === "config -z --get-all remote.fork.url")).toBe(2);

        // Published refresh lookup re-reads remote URLs after querying the provider so external
        // remote repoints during the network call are still caught.
        yield* runGit(repoDir, ["checkout", "feature/no-upstream"]);
        yield* runGit(repoDir, ["push", "-u", "fork", "feature/no-upstream"]);
        gitCommands.length = 0;

        const forkPr = yield* manager.branchPullRequest(
          { cwd: repoDir, branch: "feature/no-upstream" },
          { refresh: true },
        );
        expect(forkPr?.number).toBe(409);
        expect(listedSelectors(providerCalls)).toContain("feature/no-upstream");
        expect(countMatching((cmd) => cmd === "remote")).toBe(1);
        expect(
          countMatching((cmd) => cmd === "config --get branch.feature/no-upstream.remote"),
        ).toBe(1);
        expect(countMatching((cmd) => cmd === "config -z --get-all remote.origin.url")).toBe(2);
        expect(countMatching((cmd) => cmd === "config -z --get-all remote.fork.url")).toBe(2);
      }),
  );

  it.effect(
    "branch PR lookup drops its per-lookup memo when invalidateStatus bumps the epoch mid-lookup",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originalRemoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:old-owner/old-repository.git",
          originalRemoteDir,
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature/mid-lookup-epoch"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "epoch.txt"), "change\n");
        yield* runGit(repoDir, ["add", "epoch.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Epoch test"]);

        const replacementRemoteDir = yield* createBareRemote();
        const gitCommands: string[] = [];
        const gate = {
          matches: (args: ReadonlyArray<string>) =>
            args[0] === "for-each-ref" &&
            args.includes("refs/heads/feature/mid-lookup-epoch") &&
            args.some((arg) => arg.startsWith("refs/remotes/")),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { manager } = yield* makeManager({
          gitCommands,
          gitSpawnGate: gate,
          providerScenario: {
            prListByHeadSelector: {
              "feature/mid-lookup-epoch": [
                {
                  number: 512,
                  title: "New repo PR",
                  url: "https://github.com/new-owner/new-repository/pull/512",
                  baseRefName: "main",
                  headRefName: "feature/mid-lookup-epoch",
                  state: "open",
                  headRepositoryNameWithOwner: "new-owner/new-repository",
                  headRepositoryOwnerLogin: "new-owner",
                },
              ],
            },
          },
        });

        const inFlight = yield* Effect.forkChild(
          manager.branchPullRequest({ cwd: repoDir, branch: "feature/mid-lookup-epoch" }),
        );
        yield* Deferred.await(gate.reached);

        // After resolveBranchHeadContext has already read origin's old URL into the per-lookup memo,
        // repoint origin, publish the branch, and bump the lookup epoch via invalidateStatus.
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:new-owner/new-repository.git",
          replacementRemoteDir,
        );
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/mid-lookup-epoch"]);
        yield* manager.invalidateStatus(repoDir);
        gitCommands.length = 0;
        yield* Deferred.succeed(gate.release, undefined);

        const raced = yield* Fiber.join(inFlight);
        expect(raced?.number).toBe(512);
        expect(raced?.repositoryKey).toBe("github.com/new-owner/new-repository");
        expect(gitCommands).toContain("config -z --get-all remote.origin.url");
      }),
  );

  it.effect(
    "default branch PR lookup re-reads origin URL after a provider query to catch mid-query repoints",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originalRemoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originalRemoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:old-owner/old-repository.git",
          originalRemoteDir,
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature/mid-provider-repoint"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "repoint.txt"), "change\n");
        yield* runGit(repoDir, ["add", "repoint.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Repoint test"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/mid-provider-repoint"]);

        const replacementRemoteDir = yield* createBareRemote();
        const providerReached = yield* Deferred.make<void>();
        const providerRelease = yield* Deferred.make<void>();
        const { service: github } = createFakeSourceControlProvider({
          prListSequence: [
            [
              {
                number: 511,
                title: "Old repo PR",
                url: "https://github.com/old-owner/old-repository/pull/511",
                baseRefName: "main",
                headRefName: "feature/mid-provider-repoint",
                state: "open",
                headRepositoryNameWithOwner: "old-owner/old-repository",
                headRepositoryOwnerLogin: "old-owner",
              },
            ],
            [
              {
                number: 513,
                title: "New repo PR",
                url: "https://github.com/new-owner/new-repository/pull/513",
                baseRefName: "main",
                headRefName: "feature/mid-provider-repoint",
                state: "open",
                headRepositoryNameWithOwner: "new-owner/new-repository",
                headRepositoryOwnerLogin: "new-owner",
              },
            ],
          ],
        });
        let providerCallCount = 0;
        const { manager } = yield* makeManager({
          sourceControlProvider: {
            ...github,
            listChangeRequests: (input) =>
              Effect.gen(function* () {
                providerCallCount += 1;
                if (providerCallCount === 1) {
                  yield* Deferred.succeed(providerReached, undefined);
                  yield* Deferred.await(providerRelease);
                }
                return yield* github.listChangeRequests(input);
              }),
          },
        });

        const inFlight = yield* Effect.forkChild(
          manager.branchPullRequest({ cwd: repoDir, branch: "feature/mid-provider-repoint" }),
        );
        yield* Deferred.await(providerReached);

        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:new-owner/new-repository.git",
          replacementRemoteDir,
        );
        yield* Deferred.succeed(providerRelease, undefined);

        const raced = yield* Fiber.join(inFlight);
        expect(providerCallCount).toBe(2);
        expect(raced?.number).toBe(513);
        expect(raced?.repositoryKey).toBe("github.com/new-owner/new-repository");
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

  it.effect("status reports nothing to ship after a squash merge kept the remote branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const branch = "feature/squash-kept";
      const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
      yield* runGit(repoDir, ["fetch", "--prune", "origin"]);

      const { manager } = yield* makeManager({
        providerScenario: { prListSequence: [[squashMergedPr(branch, headSha)]] },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr?.state).toBe("merged");
      expect(status.hasUpstream).toBe(true);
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

  it.effect("status still reports work against main after a merge into another base", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const initialSha = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const branch = "feature/release-only";
      const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
      // Move the merge to release and leave main without it.
      const squashSha = (yield* runGit(repoDir, ["rev-parse", "origin/main"])).stdout.trim();
      yield* runGit(repoDir, ["push", "origin", `${squashSha}:refs/heads/release`]);
      yield* runGit(repoDir, ["push", "--force", "origin", `${initialSha}:refs/heads/main`]);
      yield* runGit(repoDir, ["fetch", "origin"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [[{ ...squashMergedPr(branch, headSha), baseRefName: "release" }]],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr?.state).toBe("merged");
      expect(status.aheadOfDefaultCount).toBe(1);
    }),
  );

  it.effect("status keeps a squash-merged branch shipped when a later PR lookup fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const branch = "feature/squash-lookup-fails";
      const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
      yield* runGit(repoDir, ["push", "origin", "--delete", branch]);
      yield* runGit(repoDir, ["fetch", "--prune", "origin"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [[squashMergedPr(branch, headSha)]],
          failWith: "Rate limited",
          failAfterCalls: 1,
        },
      });

      const first = yield* manager.status({ cwd: repoDir });
      yield* manager.invalidateStatus(repoDir);
      const second = yield* manager.status({ cwd: repoDir });

      expect(first.aheadOfDefaultCount).toBe(0);
      expect(second.pr?.state).toBe("merged");
      expect({
        aheadCount: second.aheadCount,
        aheadOfDefaultCount: second.aheadOfDefaultCount,
      }).toEqual({ aheadCount: 0, aheadOfDefaultCount: 0 });
    }),
  );

  it.effect("status keeps real divergence for a squash-merged branch that tracks its base", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      const branch = "feature/squash-tracks-main";
      const headSha = yield* squashMergeIntoRemoteMain(repoDir, branch);
      yield* runGit(repoDir, ["fetch", "origin"]);
      yield* runGit(repoDir, ["branch", "--set-upstream-to", "origin/main"]);

      const { manager } = yield* makeManager({
        providerScenario: { prListSequence: [[squashMergedPr(branch, headSha)]] },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr?.state).toBe("merged");
      expect({ aheadCount: status.aheadCount, behindCount: status.behindCount }).toEqual({
        aheadCount: 1,
        behindCount: 1,
      });
    }),
  );

  it.effect("status reports nothing to ship after a squash merge into a non-origin default", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["branch", "-m", "develop"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "upstream", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "upstream", "develop"]);
      yield* runGit(repoDir, ["remote", "set-head", "upstream", "develop"]);
      const branch = "feature/squash-develop";
      yield* runGit(repoDir, ["checkout", "-b", branch]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "squash.txt"), "one\ntwo\n");
      yield* runGit(repoDir, ["add", "squash.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Feature work"]);
      yield* runGit(repoDir, ["push", "-u", "upstream", branch]);
      const headSha = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const squash = yield* runGit(repoDir, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "upstream/develop",
        "-m",
        "Feature work (#217)",
      ]);
      yield* runGit(repoDir, ["push", "upstream", `${squash.stdout.trim()}:refs/heads/develop`]);
      yield* runGit(repoDir, ["fetch", "upstream"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          prListSequence: [[{ ...squashMergedPr(branch, headSha), baseRefName: "develop" }]],
        },
      });

      const status = yield* manager.status({ cwd: repoDir });

      expect(status.pr?.state).toBe("merged");
      expect({
        aheadCount: status.aheadCount,
        aheadOfDefaultCount: status.aheadOfDefaultCount,
      }).toEqual({ aheadCount: 0, aheadOfDefaultCount: 0 });
    }),
  );

  it.each([
    [
      "https://github.example.com/team/repository/pull/42?tab=files",
      "github.example.com/team/repository",
    ],
    [
      "https://gitlab.example.com/group/subgroup/repository/-/merge_requests/42",
      "gitlab.example.com/group/subgroup/repository",
    ],
    ["https://bitbucket.org/team/repository/pull-requests/42", "bitbucket.org/team/repository"],
    ["https://codeberg.org/team/repository/pulls/42", "codeberg.org/team/repository"],
    [
      "http://code.example:3000/forgejo/team/repository/pulls/42/files",
      "code.example/forgejo/team/repository",
    ],
    [
      "https://dev.azure.com/org/project/_git/repository/pullrequest/42",
      "dev.azure.com/org/project/_git/repository",
    ],
    [
      "https://org.visualstudio.com/project/_git/repository/pullrequest/42",
      "org.visualstudio.com/project/_git/repository",
    ],
    [
      "https://gitlab.example/group/pull/123/repository/-/merge_requests/42",
      "gitlab.example/group/pull/123/repository",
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

  it.effect("finds a fork branch's open PR past a full page of other forks' PRs", () =>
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
        "git@github.com:team/repository.git",
        originDir,
      );
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "fork",
        "git@github.com:alice/repository.git",
        forkDir,
      );
      const otherForks: FakeChangeRequest[] = Array.from({ length: 100 }, (_, index) => ({
        number: 200 - index,
        title: "Update docs",
        url: `https://github.com/team/repository/pull/${200 - index}`,
        baseRefName: "main",
        headRefName: "feature",
        state: "open",
        isCrossRepository: true,
        headRepositoryNameWithOwner: `fork-${index + 1}/repository`,
        headRepositoryOwnerLogin: `fork-${index + 1}`,
      }));
      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListSequenceByHeadSelector: { feature: [otherForks, otherForks] },
          prListByHeadSelector: {
            "alice:feature": [
              {
                number: 1,
                title: "This fork",
                url: "https://github.com/team/repository/pull/1",
                baseRefName: "main",
                headRefName: "feature",
                state: "open",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "alice/repository",
                headRepositoryOwnerLogin: "alice",
              },
            ],
          },
        },
      });

      expect(yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature" })).toMatchObject({
        number: 1,
        state: "open",
      });
      expect(listed(providerCalls).map((call) => [call.headSelector, call.state])).toEqual([
        ["feature", "all"],
        ["alice:feature", "open"],
      ]);
    }),
  );

  it.effect.each([
    { remoteUrl: "git@gitlab.com:Group/Subgroup/Fork.git", setUpstream: true },
    { remoteUrl: "git@gitlab.com:Group/Subgroup/Fork.git", setUpstream: false },
    { remoteUrl: "https://gitlab.com/Group/Subgroup/Fork.git", setUpstream: true },
    { remoteUrl: "https://gitlab.com/Group/Subgroup/Fork.git", setUpstream: false },
  ] as const)(
    "matches nested-group forks for $remoteUrl/$setUpstream",
    ({ remoteUrl, setUpstream }) =>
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
        yield* runGit(repoDir, ["push", ...(setUpstream ? ["-u"] : []), "fork", branch]);
        const upstream = yield* runGit(repoDir, [
          "for-each-ref",
          "--format=%(upstream:short)",
          `refs/heads/${branch}`,
        ]);
        expect(upstream.stdout.trim()).toBe(setUpstream ? `fork/${branch}` : "");
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@gitlab.com:Group/Upstream/Repository.git",
          originDir,
        );
        yield* configureVisibleRemoteUrlWithLocalRewrite(repoDir, "fork", remoteUrl, forkDir);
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

  it.effect("matches a GitCafe PR to its branch through a percent-escaped HTTPS origin", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature"]);
      yield* configureVisibleRemoteUrlWithLocalRewrite(
        repoDir,
        "origin",
        "https://git.cafe/%74eam/project.git",
        originDir,
      );
      const fake = createFakeSourceControlProvider({
        kind: "gitcafe",
        headBranchProbe: null,
        prListOtherwise: [
          {
            number: 7,
            title: "Feature",
            url: "https://git.cafe/team/project/pulls/7",
            baseRefName: "main",
            headRefName: "feature",
            isCrossRepository: false,
            headRepositoryNameWithOwner: "team/project",
            headRepositoryOwnerLogin: "team",
          },
        ],
      });
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...fake.service,
          repositoryNameFromRemoteUrl: (url) =>
            decodeURIComponent(url.replace(/^https:\/\/git\.cafe\/(.+)\.git$/u, "$1")),
        },
      });

      expect(yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature" })).toMatchObject({
        number: 7,
      });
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

  it.effect(
    "status ignores synthetic local branch aliases when the upstream remote name contains slashes",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const upstreamDir = yield* createBareRemote();
        yield* configureRemote(repoDir, "origin", originDir, "origin");
        yield* configureRemote(repoDir, "my-org/upstream", upstreamDir, "my-org/upstream");

        yield* runGit(repoDir, ["checkout", "-b", "effect-atom"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "effect-atom"]);
        yield* runGit(repoDir, ["push", "-u", "my-org/upstream", "effect-atom"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:pingdotgg/codething-mvp.git",
          originDir,
        );
        yield* runGit(repoDir, ["config", "remote.origin.pushurl", originDir]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "my-org/upstream",
          "ssh://git@github.com/pingdotgg/codething-mvp.git",
          upstreamDir,
        );
        yield* runGit(repoDir, ["config", "remote.my-org/upstream.pushurl", upstreamDir]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "effect-atom"]);
        yield* runGit(repoDir, ["checkout", "--track", "my-org/upstream/effect-atom"]);

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListByHeadSelector: {
              "effect-atom": [
                {
                  number: 1618,
                  title: "Correct PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1618",
                  baseRefName: "main",
                  headRefName: "effect-atom",
                  state: "open",
                  updatedAt: "2026-03-01T10:00:00Z",
                },
              ],
              "upstream/effect-atom": [
                {
                  number: 1518,
                  title: "Wrong PR",
                  url: "https://github.com/pingdotgg/t3code/pull/1518",
                  baseRefName: "main",
                  headRefName: "upstream/effect-atom",
                  state: "open",
                  updatedAt: "2026-04-01T10:00:00Z",
                },
              ],
            },
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.refName).toBe("upstream/effect-atom");
        expect(status.pr).toEqual({
          number: 1618,
          title: "Correct PR",
          url: "https://github.com/pingdotgg/t3code/pull/1618",
          baseRef: "main",
          headRef: "effect-atom",
          state: "open",
          updatedAt: "2026-03-01T10:00:00.000Z",
        });
        expect(listedSelectors(providerCalls).includes("upstream/effect-atom")).toBe(false);
        expect(listedSelectors(providerCalls).includes("pingdotgg:upstream/effect-atom")).toBe(
          false,
        );
        expect(
          listedSelectors(providerCalls).includes("my-org/upstream:upstream/effect-atom"),
        ).toBe(false);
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

  it.effect("branch PR lookup ignores the PR of a local branch the branch tracks", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "develop"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
      // `--track` from a local branch, or `branch.autoSetupMerge=always`, records remote ".".
      yield* runGit(repoDir, ["checkout", "-b", "feature/local-base", "--track", "develop"]);

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          prListByHeadSelector: {
            develop: [
              {
                number: 61,
                title: "Release develop",
                url: "https://github.com/pingdotgg/codething-mvp/pull/61",
                baseRefName: "main",
                headRefName: "develop",
                state: "open",
                updatedAt: "2026-05-01T10:00:00Z",
              },
            ],
            // Someone else's branch of the same name; this one was never pushed.
            "feature/local-base": [
              {
                number: 62,
                title: "Another local base",
                url: "https://github.com/pingdotgg/codething-mvp/pull/62",
                baseRefName: "main",
                headRefName: "feature/local-base",
                state: "open",
                updatedAt: "2026-05-01T10:00:00Z",
              },
            ],
          },
        },
      });

      const status = yield* manager.status({ cwd: repoDir });
      expect(status.refName).toBe("feature/local-base");
      expect(status.pr).toBeNull();
      expect(listedSelectors(providerCalls).includes("develop")).toBe(false);

      const branchPullRequest = yield* manager.branchPullRequest({
        cwd: repoDir,
        branch: "feature/local-base",
      });
      expect(branchPullRequest).toBeNull();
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

  it.effect(
    "status finds a fork PR pushed under the branch's own name despite a default upstream",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
        yield* configureRemote(repoDir, "team/fork", forkDir, "team/fork");
        yield* runGit(repoDir, ["checkout", "-b", "feature/fork-plain", "origin/main"]);
        yield* runGit(repoDir, ["push", "team/fork", "feature/fork-plain"]);
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "git@github.com:pingdotgg/codething-mvp.git",
          originDir,
        );
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "team/fork",
          "git@github.com:contributor/codething-mvp.git",
          forkDir,
        );

        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            prListByHeadSelector: {
              "feature/fork-plain": [
                {
                  number: 89,
                  title: "Fork PR pushed without -u",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/89",
                  baseRefName: "main",
                  headRefName: "feature/fork-plain",
                  state: "open",
                  updatedAt: "2026-05-01T10:00:00Z",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "contributor/codething-mvp",
                  headRepositoryOwnerLogin: "contributor",
                },
              ],
            },
          },
        });

        const status = yield* manager.status({ cwd: repoDir });
        expect(status.pr?.number).toBe(89);
        expect(listedSelectors(providerCalls).includes("feature/fork-plain")).toBe(true);
        expect(
          listedSelectors(providerCalls).some((selector) => selector.startsWith("contributor:")),
        ).toBe(false);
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

  it.effect(
    "status does not reuse a stale PR after the branch is retargeted to a different upstream",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-retarget"]);

        const originRemote = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originRemote]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-retarget"]);

        const existingPr = {
          number: 214,
          title: "Sticky PR",
          url: "https://github.com/pingdotgg/codething-mvp/pull/214",
          baseRefName: "main",
          headRefName: "feature/pr-retarget",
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

        const forkRemote = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork", forkRemote]);
        yield* runGit(repoDir, ["push", "fork", "feature/pr-retarget"]);
        yield* runGit(repoDir, [
          "branch",
          "--set-upstream-to=fork/feature/pr-retarget",
          "feature/pr-retarget",
        ]);

        yield* manager.invalidateStatus(repoDir);
        const second = yield* manager.status({ cwd: repoDir });
        expect(second.pr).toBeNull();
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
            return Effect.succeed({ subject: "Implement stacked git actions", body: "" });
          },
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
      });

      expect(result.branch.status).toBe("skipped_not_requested");
      expect(result.commit.status).toBe("created");
      expect(result.push.status).toBe("skipped_not_requested");
      expect(result.pr.status).toBe("skipped_not_requested");
      expect(generatedPolicy).toMatchObject({ commitInstructions: "Use a direct tone." });
      expect(result.toast).toMatchObject({
        description: "Implement stacked git actions",
        cta: {
          kind: "run_action",
          label: "Push",
          action: {
            kind: "push",
          },
        },
      });
      expect(result.toast.title).toMatch(/^Committed [0-9a-f]{7}$/);
      expect(
        yield* runGit(repoDir, ["log", "-1", "--pretty=%s"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("Implement stacked git actions");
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

  it.effect(
    "truncates commit subjects, toast descriptions, and hook output without splitting an emoji",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
          `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(499)}😀bbbb'\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split emoji\n");
        const { manager } = yield* makeManager({
          textGeneration: {
            generateCommitMessage: () =>
              Effect.succeed({ subject: `${"a".repeat(71)}😀bb`, body: "" }),
          },
        });
        const events: GitActionProgressEvent[] = [];

        const split = yield* runStackedAction(
          manager,
          {
            cwd: repoDir,
            action: "commit",
            commitMessage: `${"a".repeat(68)}😀bbbb`,
          },
          {
            actionId: "action-emoji-toast",
            progressReporter: {
              publish: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
            },
          },
        );

        expect(split.toast.description).toBe(`${"a".repeat(68)}...`);
        const hookLines = events
          .filter(
            (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
              event.kind === "hook_output",
          )
          .map((event) => event.text);
        expect(hookLines).toContain("a".repeat(499));

        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "whole emoji\n");
        const intact = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          commitMessage: `${"a".repeat(67)}😀bbbb`,
        });

        expect(intact.toast.description).toBe(`${"a".repeat(67)}😀...`);

        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "generated emoji\n");
        const generated = yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

        expect(generated.commit.subject).toBe("a".repeat(71));
        expect(generated.toast.description).toBe("a".repeat(71));
      }),
  );

  it.effect(
    "truncates toast descriptions and hook output without cutting a combining mark off its letter",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".git", "hooks"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".git", "hooks", "pre-commit"),
          `#!/bin/sh\nprintf '%s\\n' '${"a".repeat(499)}e\u0301bbbb'\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "split mark\n");
        const { manager } = yield* makeManager();
        const events: GitActionProgressEvent[] = [];

        const result = yield* runStackedAction(
          manager,
          {
            cwd: repoDir,
            action: "commit",
            commitMessage: `${"a".repeat(68)}e\u0301bbbb`,
          },
          {
            actionId: "action-mark-toast",
            progressReporter: {
              publish: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
            },
          },
        );

        expect(result.toast.description).toBe(`${"a".repeat(68)}...`);
        const hookLines = events
          .filter(
            (event): event is Extract<GitActionProgressEvent, { kind: "hook_output" }> =>
              event.kind === "hook_output",
          )
          .map((event) => event.text);
        expect(hookLines).toContain("a".repeat(499));
      }),
  );

  it.effect("lowercases a capitalized Conventional Commits description", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const subjects = ["ci: Run E2E on pull requests", "feat(web)!: A new layout"];
      const queued = [...subjects];

      const { manager } = yield* makeManager({
        serverSettings: { sourceControlWritingStyle: { mode: "conventional_commits" as const } },
        textGeneration: {
          generateCommitMessage: () => Effect.succeed({ subject: queued.shift() ?? "", body: "" }),
        },
      });

      const committed: Array<string> = [];
      for (const [index] of subjects.entries()) {
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), `change ${index}\n`);
        yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });
        committed.push((yield* runGit(repoDir, ["log", "-1", "--pretty=%s"])).stdout.trim());
      }

      expect(committed).toEqual(["ci: run E2E on pull requests", "feat(web)!: a new layout"]);
    }),
  );

  it.effect("includes CLAUDE.md for Claude writers only when it differs from AGENTS.md", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "AGENTS.md"), "Use imperative subjects.\n");
      NodeFS.copyFileSync(NodePath.join(repoDir, "AGENTS.md"), NodePath.join(repoDir, "CLAUDE.md"));
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\n");
      const commitInstructions: Array<string | undefined> = [];

      const { manager } = yield* makeManager({
        serverSettings: {
          textGenerationModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-5",
          },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            commitInstructions.push(input.policy?.commitInstructions);
            return Effect.succeed({ subject: "Update readme", body: "" });
          },
        },
      });

      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

      NodeFS.writeFileSync(NodePath.join(repoDir, "CLAUDE.md"), "Mention the Claude provider.\n");
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello again\n");
      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

      expect(commitInstructions[0]).toContain("Local AGENTS.md:\nUse imperative subjects.");
      expect(commitInstructions[0]).not.toContain("Local CLAUDE.md:");
      expect(commitInstructions[1]).toContain("Local CLAUDE.md:\nMention the Claude provider.");
    }),
  );

  it.effect("keeps signature output out of recent commit subjects", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const signingKey = NodePath.join(yield* makeTempDir("t3code-git-signing-key-"), "key");
      NodeChildProcess.execFileSync("ssh-keygen", [
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-f",
        signingKey,
      ]);
      yield* runGit(repoDir, ["config", "gpg.format", "ssh"]);
      // A global signer such as 1Password's cannot use the fixture's generated key.
      yield* runGit(repoDir, ["config", "gpg.ssh.program", "ssh-keygen"]);
      yield* runGit(repoDir, ["config", "user.signingkey", `${signingKey}.pub`]);
      yield* runGit(repoDir, ["config", "log.showSignature", "true"]);
      yield* runGit(repoDir, ["commit", "--amend", "-S", "--no-edit"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello again\n");
      let commitInstructions: string | undefined;

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) => {
            commitInstructions = input.policy?.commitInstructions;
            return Effect.succeed({ subject: "Update readme", body: "" });
          },
        },
      });

      yield* runStackedAction(manager, { cwd: repoDir, action: "commit" });

      expect(commitInstructions).toMatch(
        /Recent commit subjects from this repository:\nInitial commit$/,
      );
    }),
  );

  it.effect("falls back when the dedicated source control writer is unavailable", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nworld\n");
      const missingInstanceId = ProviderInstanceId.make("missing_writer");
      let generatedModelSelection:
        | TextGeneration.CommitMessageGenerationInput["modelSelection"]
        | undefined;

      const { manager } = yield* makeManager({
        serverSettings: {
          providerInstances: {
            [missingInstanceId]: {
              driver: ProviderDriverKind.make("missing-driver"),
              config: {},
            },
          },
          sourceControlWriterModelSelection: {
            instanceId: missingInstanceId,
            model: "missing-model",
          },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedModelSelection = input.modelSelection;
            return Effect.succeed({ subject: "Use the available writer", body: "" });
          },
        },
      });

      yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
      });

      expect(generatedModelSelection).toEqual(DEFAULT_SERVER_SETTINGS.textGenerationModelSelection);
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
        projectId,
      });

      expect(generatedModelSelection?.instanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    }),
  );

  it.effect("prefers a V2-native thread's project settings over an explicit project", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nproject\n");
      const projectId = ProjectId.make("project:git-settings");
      const threadId = ThreadId.make("thread:git-settings");
      const projectModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-project-writer",
      };
      const providerInstanceId = ProviderInstanceId.make("codex");
      const createdAt = DateTime.makeUnsafe("2026-09-27T00:00:00.000Z");
      let generatedModelSelection:
        | TextGeneration.CommitMessageGenerationInput["modelSelection"]
        | undefined;

      const { manager } = yield* makeManager({
        serverSettings: {
          projectSettingsOverrides: { [projectId]: { textGenerationModelSelection: projectModel } },
        },
        textGeneration: {
          generateCommitMessage: (input) => {
            generatedModelSelection = input.modelSelection;
            return Effect.succeed({ subject: "Use the project writer", body: "" });
          },
        },
        seed: Effect.gen(function* () {
          yield* (yield* ProjectStore.ProjectStoreV2).apply({
            sequence: 1,
            eventId: EventId.make("event:git-settings:project"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: DateTime.formatIso(createdAt),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId,
              title: "Git settings",
              workspaceRoot: "/elsewhere",
              defaultModelSelection: null,
              scripts: [],
              createdAt: DateTime.formatIso(createdAt),
              updatedAt: DateTime.formatIso(createdAt),
            },
          });
          yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
            id: EventId.make("event:git-settings:thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: createdAt,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: "Git settings",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: repoDir,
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
        }),
      });

      yield* manager.runStackedAction({
        actionId: "test-action-id",
        cwd: repoDir,
        action: "commit",
        threadId,
        projectId: ProjectId.make("project:other"),
      });

      expect(generatedModelSelection).toEqual(projectModel);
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

  it.effect.each([{ indexLockedAfterCommit: false }, { indexLockedAfterCommit: true }])(
    "commits only selected files when filePaths is provided (index locked after commit: $indexLockedAfterCommit)",
    ({ indexLockedAfterCommit }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const lockPath = NodePath.join(repoDir, ".git/index.lock");
        if (indexLockedAfterCommit) {
          yield* runGit(repoDir, ["config", "core.hooksPath", ".git/hooks"]);
          NodeFS.mkdirSync(NodePath.join(repoDir, ".git/hooks"), { recursive: true });
          const hookPath = NodePath.join(repoDir, ".git/hooks/post-commit");
          NodeFS.writeFileSync(
            hookPath,
            '#!/bin/sh\n: > "$(git rev-parse --absolute-git-dir)/index.lock"\n',
          );
          NodeFS.chmodSync(hookPath, 0o755);
        }
        NodeFS.writeFileSync(NodePath.join(repoDir, "a.txt"), "file a\n");
        NodeFS.writeFileSync(NodePath.join(repoDir, "b.txt"), "file b\n");

        const { manager } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          filePaths: ["a.txt"],
        });

        expect(result.commit.status).toBe("created");
        expect(result.commit).not.toHaveProperty("indexSyncFailed");
        expect(NodeFS.existsSync(lockPath)).toBe(indexLockedAfterCommit);
        if (indexLockedAfterCommit) {
          expect(result.toast.description).toBe(
            "Git could not update its index after the commit. Check git status before your next commit.",
          );
          NodeFS.rmSync(lockPath);
        } else {
          expect(result.toast.description).toBe(result.commit.subject);
        }

        const statusStdout = yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
          Effect.map((r) => r.stdout),
        );
        expect(statusStdout).toContain("b.txt");
        expect(statusStdout).not.toContain("a.txt");
      }),
  );

  it.effect("creates feature branch, commits, and pushes with featureBranch option", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nfeature-branch\n");
      let generatedCount = 0;

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: (input) =>
            Effect.sync(() => {
              generatedCount += 1;
              return {
                subject: "Implement stacked git actions",
                body: "",
                ...(input.includeBranch ? { branch: "feature/implement-stacked-git-actions" } : {}),
              };
            }),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
        featureBranch: true,
      });

      expect(result.branch.status).toBe("created");
      expect(result.branch.name).toBe("feature/implement-stacked-git-actions");
      expect(result.commit.status).toBe("created");
      expect(result.push.status).toBe("pushed");
      expect(result.toast).toMatchObject({
        description: "Implement stacked git actions",
        cta: {
          kind: "run_action",
          label: "Create PR",
          action: {
            kind: "create_pr",
          },
        },
      });
      expect(result.toast.title).toMatch(
        /^Pushed [0-9a-f]{7} to origin\/feature\/implement-stacked-git-actions$/,
      );
      expect(
        yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
          Effect.map((result) => result.stdout.trim()),
        ),
      ).toBe("feature/implement-stacked-git-actions");

      const mainSha = yield* runGit(repoDir, ["rev-parse", "main"]).pipe(
        Effect.map((r) => r.stdout.trim()),
      );
      const mergeBase = yield* runGit(repoDir, ["merge-base", "main", "HEAD"]).pipe(
        Effect.map((r) => r.stdout.trim()),
      );
      expect(mergeBase).toBe(mainSha);
      expect(generatedCount).toBe(1);
    }),
  );

  it.effect.each([{ indexLocked: false }, { indexLocked: true }])(
    "reports the branch after a failing post-checkout hook switches HEAD (index locked: $indexLocked)",
    ({ indexLocked }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(cwd);
        yield* runGit(cwd, ["config", "core.hooksPath", ".git/hooks"]);
        NodeFS.mkdirSync(NodePath.join(cwd, ".git", "hooks"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(cwd, ".git", "hooks", "post-checkout"),
          `#!/bin/sh\n${indexLocked ? ": > .git/index.lock\n" : ""}exit 1\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
        const { manager } = yield* makeManager();
        const events: GitActionProgressEvent[] = [];
        const error = yield* runStackedAction(
          manager,
          { cwd, action: "commit", featureBranch: true, commitMessage: "Retry checkout" },
          {
            progressReporter: {
              publish: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
            },
          },
        ).pipe(Effect.flip);

        expect(error).toBeInstanceOf(GitCommandError);
        expect(NodeFS.existsSync(NodePath.join(cwd, ".git", "index.lock"))).toBe(indexLocked);
        expect((yield* runGit(cwd, ["branch", "--show-current"])).stdout.trim()).toBe(
          "feature/retry-checkout",
        );
        expect(events.at(-1)).toMatchObject({
          kind: "action_failed",
          phase: "branch",
          createdBranch: "feature/retry-checkout",
        });
      }),
  );

  it.effect.each([
    { initialBranch: "main", expectedBranch: "feature/initial-commit" },
    { initialBranch: "feature/initial-commit", expectedBranch: "feature/initial-commit-2" },
  ])(
    "creates a feature branch and initial commit from unborn $initialBranch",
    ({ initialBranch, expectedBranch }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* runGit(repoDir, ["init", "-b", initialBranch]);
        yield* runGit(repoDir, ["config", "user.name", "Test User"]);
        yield* runGit(repoDir, ["config", "user.email", "test@example.com"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "staged.txt"), "staged\n");
        yield* runGit(repoDir, ["add", "staged.txt"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello unborn\n");

        const { manager } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "commit",
          featureBranch: true,
          commitMessage: "Initial commit",
        });

        expect(result.branch).toEqual({ status: "created", name: expectedBranch });
        expect(result.commit.status).toBe("created");
        expect((yield* runGit(repoDir, ["symbolic-ref", "--short", "HEAD"])).stdout.trim()).toBe(
          expectedBranch,
        );
        expect((yield* runGit(repoDir, ["log", "-1", "--format=%s"])).stdout.trim()).toBe(
          "Initial commit",
        );
        expect((yield* runGit(repoDir, ["branch", "--list", initialBranch])).stdout.trim()).toBe(
          "",
        );
        expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
      }),
  );

  it.effect("does not create a feature branch when an unborn repository gains a commit first", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-manager-");
      yield* runGit(cwd, ["init", "-b", "main"]);
      yield* runGit(cwd, ["config", "user.name", "Test User"]);
      yield* runGit(cwd, ["config", "user.email", "test@example.com"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
      const { manager } = yield* makeManager();

      const error = yield* runStackedAction(
        manager,
        { cwd, action: "commit", featureBranch: true, commitMessage: "Initial commit" },
        {
          beforeCheckout: Effect.sync(() => {
            NodeChildProcess.execFileSync(
              "git",
              ["commit", "--allow-empty", "-m", "External initial commit"],
              { cwd, stdio: "ignore" },
            );
          }),
        },
      ).pipe(Effect.flip);

      expect(error.message).toContain(`main is no longer checked out at ${cwd}`);
      expect((yield* runGit(cwd, ["branch", "--list", "feature/*"])).stdout.trim()).toBe("");
      expect((yield* runGit(cwd, ["symbolic-ref", "--short", "HEAD"])).stdout.trim()).toBe("main");
    }),
  );

  it.effect.each([
    {
      name: "a branch switch",
      start: ["switch", "main"],
      moveTo: ["switch", "terminal-work"],
      from: "main",
    },
    {
      name: "a detached commit switch",
      start: ["switch", "--detach", "main"],
      moveTo: ["switch", "--detach", "terminal-work"],
      from: "The starting commit",
    },
  ])("does not create a feature branch after $name moves the checkout", (scenario) =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(cwd);
      yield* runGit(cwd, ["switch", "-c", "terminal-work"]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Unrelated branch commit"]);
      yield* runGit(cwd, scenario.start);
      NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
      const { manager } = yield* makeManager();

      const error = yield* runStackedAction(
        manager,
        { cwd, action: "commit", featureBranch: true, commitMessage: "Add local notes" },
        {
          beforeCheckout: Effect.sync(() => {
            NodeChildProcess.execFileSync("git", scenario.moveTo, { cwd, stdio: "ignore" });
          }),
        },
      ).pipe(Effect.flip);

      expect(error.message).toContain(`${scenario.from} is no longer checked out at ${cwd}`);
      expect((yield* runGit(cwd, ["branch", "--list", "feature/*"])).stdout.trim()).toBe("");
      expect((yield* runGit(cwd, ["status", "--porcelain"])).stdout).toContain("README.md");
    }),
  );

  it.effect("starts a feature branch from the starting branch after a later checkout switch", () =>
    Effect.gen(function* () {
      const cwd = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(cwd);
      const mainSha = (yield* runGit(cwd, ["rev-parse", "main"])).stdout.trim();
      yield* runGit(cwd, ["switch", "-c", "terminal-work"]);
      yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Unrelated branch commit"]);
      yield* runGit(cwd, ["switch", "main"]);
      NodeFS.writeFileSync(NodePath.join(cwd, "README.md"), "pending change\n");
      let checkingOut = false;
      const gate = {
        matches: (args: ReadonlyArray<string>) =>
          checkingOut && args.join(" ") === "symbolic-ref --quiet HEAD",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({ gitSpawnGate: gate });

      const action = yield* Effect.forkChild(
        runStackedAction(
          manager,
          { cwd, action: "commit", featureBranch: true, commitMessage: "Add local notes" },
          {
            beforeCheckout: Effect.sync(() => {
              checkingOut = true;
            }),
          },
        ),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(cwd, ["switch", "terminal-work"]);
      yield* Deferred.succeed(gate.release, undefined);
      const result = yield* Fiber.join(action);

      expect(result.branch).toEqual({ status: "created", name: "feature/add-local-notes" });
      expect((yield* runGit(cwd, ["rev-parse", "HEAD^"])).stdout.trim()).toBe(mainSha);
    }),
  );

  it.effect.each([
    { branch: "fix/name", existingBranches: ["fix"], expected: "fix-2/name" },
    { branch: "fix/name", existingBranches: ["fix/name/child"], expected: "fix/name-2" },
  ])("commits on $expected when $branch has ref namespace collisions", (scenario) =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const mainSha = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
      for (const branch of scenario.existingBranches) {
        yield* runGit(repoDir, ["branch", branch]);
      }
      NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\nnamespace-collision\n");

      const { manager } = yield* makeManager({
        textGeneration: {
          generateCommitMessage: () =>
            Effect.succeed({
              subject: "Fix namespace collision",
              body: "",
              branch: scenario.branch,
            }),
        },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit",
        featureBranch: true,
      });

      expect(result.branch).toEqual({ status: "created", name: scenario.expected });
      expect(result.commit.status).toBe("created");
      expect((yield* runGit(repoDir, ["branch", "--show-current"])).stdout.trim()).toBe(
        scenario.expected,
      );
      expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout.trim()).toBe("");
      for (const branch of ["main", ...scenario.existingBranches]) {
        expect((yield* runGit(repoDir, ["rev-parse", branch])).stdout.trim()).toBe(mainSha);
      }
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
        yield* fs.writeFileString(NodePath.join(cwd, "feature.txt"), "feature\n");
        const gate = {
          matches: (args: ReadonlyArray<string>) => args.includes("push"),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { manager } = yield* makeManager({ gitSpawnGate: gate });
        const workflow = yield* GitWorkflowService.make.pipe(
          Effect.provideService(GitManager.GitManager, manager),
          Effect.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
        );

        const events: string[] = [];
        const record = (name: string) => Effect.sync(() => events.push(name));
        const action = yield* workflow
          .runStackedAction(
            { cwd, actionId: "publish", action: "commit_push", featureBranch: true },
            {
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
        expect((yield* Fiber.join(action)).push.status).toBe("pushed");
        yield* Fiber.join(checkout);
        yield* Fiber.join(later);
        yield* Fiber.join(cleanup);
        expect(duringPush).toEqual(["checkout", "start"]);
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

  it.effect("pushes the confirmed branch when the checkout moves during the push", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "HEAD:main"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/moved"]);
      const initial = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      yield* runGit(repoDir, ["config", "push.default", "current"]);
      yield* runGit(repoDir, ["switch", "-c", "feature/moved"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Feature work"]);
      yield* runGit(repoDir, ["switch", "main"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Main work"]);
      const mainTip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const gate = {
        matches: (args: ReadonlyArray<string>) =>
          args.join(" ") === "config --get branch.main.remote",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({ gitSpawnGate: gate });

      const action = yield* Effect.forkChild(
        runStackedAction(manager, { cwd: repoDir, action: "push", expectedBranch: "main" }),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(repoDir, ["switch", "feature/moved"]);
      yield* Deferred.succeed(gate.release, undefined);
      const result = yield* Fiber.join(action);

      expect(result.push.status).toBe("pushed");
      const remoteTip = (branch: string) =>
        runGit(remoteDir, ["--git-dir=.", "rev-parse", branch]).pipe(
          Effect.map((output) => output.stdout.trim()),
        );
      expect(yield* remoteTip("main")).toBe(mainTip);
      expect(yield* remoteTip("feature/moved")).toBe(initial);
    }),
  );

  it.effect("opens no request for another branch when the checkout moves during the push", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["switch", "-c", "feature/other"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Other work"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/other"]);
      yield* runGit(repoDir, ["switch", "-c", "feature/started", "main"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/started"]);
      yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "Started work"]);
      const startedTip = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
      const gate = {
        // The push's own status read, after it learned which branch is checked out.
        matches: (args: ReadonlyArray<string>) =>
          args.slice(0, 3).join(" ") === "rev-list --left-right --count",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager, providerCalls } = yield* makeManager({ gitSpawnGate: gate });

      const action = yield* Effect.forkChild(
        runStackedAction(manager, { cwd: repoDir, action: "create_pr" }).pipe(Effect.flip),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(repoDir, ["switch", "feature/other"]);
      yield* Deferred.succeed(gate.release, undefined);
      const error = yield* Fiber.join(action);

      expect(error.message).toContain(`feature/started is no longer checked out at ${repoDir}.`);
      expect(
        (yield* runGit(remoteDir, ["--git-dir=.", "rev-parse", "feature/started"])).stdout.trim(),
      ).toBe(startedTip);
      expect(providerCalls.map((call) => call.operation)).not.toContain("createChangeRequest");
      expect(providerCalls).not.toContainEqual(
        expect.objectContaining({ headSelector: "feature/other" }),
      );
    }),
  );

  it.effect("finishes a pushed commit when the final status read fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/status-after-push"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");
      const gate = {
        matches: (args: ReadonlyArray<string>) => args[0] === "push",
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const events: GitActionProgressEvent[] = [];
      const { manager } = yield* makeManager({ gitSpawnGate: gate });

      const action = yield* Effect.forkChild(
        runStackedAction(
          manager,
          { cwd: repoDir, action: "commit_push", commitMessage: "Status after push" },
          {
            progressReporter: {
              publish: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }),
            },
          },
        ),
      );
      yield* Deferred.await(gate.reached);
      NodeFS.appendFileSync(NodePath.join(repoDir, ".git", "config"), "\n[broken\n");
      yield* Deferred.succeed(gate.release, undefined);
      const result = yield* Fiber.join(action);

      expect(result.push.status).toBe("pushed");
      expect(result.toast.cta).toEqual({ kind: "none" });
      expect(events.at(-1)?.kind).toBe("action_finished");
      expect(
        (yield* runGit(remoteDir, [
          "--git-dir=.",
          "log",
          "-1",
          "--pretty=%s",
          "feature/status-after-push",
        ])).stdout.trim(),
      ).toBe("Status after push");
    }),
  );

  it.effect("hands the branch base to the host when a failed first push is retried", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "HEAD:main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/retried-push", "--track", "origin/main"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "retried.txt"), "retried\n");
      yield* runGit(repoDir, ["add", "retried.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Retried push"]);
      const rejectOnce = NodePath.join(remoteDir, "reject-once");
      NodeFS.writeFileSync(rejectOnce, "");
      NodeFS.writeFileSync(
        NodePath.join(remoteDir, "hooks", "pre-receive"),
        `#!/bin/sh\nif [ -f "${rejectOnce}" ]; then rm "${rejectOnce}"; exit 1; fi\n`,
        { mode: 0o755 },
      );

      const recorded: Array<{ branch: string; baseBranch: string }> = [];
      const { service } = createFakeSourceControlProvider();
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          recordBranchBase: ({ branch, baseBranch }) =>
            Effect.sync(() => {
              recorded.push({ branch, baseBranch });
            }),
        },
      });
      const failed = yield* runStackedAction(manager, { cwd: repoDir, action: "push" }).pipe(
        Effect.flip,
      );
      expect(failed).toBeDefined();
      const result = yield* runStackedAction(manager, { cwd: repoDir, action: "push" });

      expect(result.push.status).toBe("pushed");
      expect(recorded).toEqual([{ branch: "feature/retried-push", baseBranch: "main" }]);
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

  it.effect.each([
    { localBranch: "develop" },
    // Pushes to origin's develop under a name that differs from the base.
    { localBranch: "origin/develop" },
  ] as const)(
    "commit_push_pr refuses to commit or push on the default branch when origin/HEAD is missing ($localBranch)",
    ({ localBranch }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", "main", "develop"]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
        if (localBranch !== "develop") yield* runGit(repoDir, ["checkout", "-b", localBranch]);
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

  it.effect("commit_push_pr on the default branch returns its open PR into another base", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      const releasePr = {
        number: 43,
        title: "Release",
        url: "https://github.com/pingdotgg/codething-mvp/pull/43",
        baseRefName: "release",
        headRefName: "main",
      };

      const { manager } = yield* makeManager({
        providerScenario: { defaultBranch: "main", prListSequence: [[releasePr], [releasePr]] },
      });
      const result = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push_pr",
      });

      expect(result.pr.status).toBe("opened_existing");
      expect(result.pr.number).toBe(43);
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

  it.effect("create_pr reports a created PR when the lookup after creation fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/lookup-after-create"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "lookup.txt"), "lookup\n");
      yield* runGit(repoDir, ["add", "lookup.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Lookup after create"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/lookup-after-create"]);

      const { service: github } = createFakeSourceControlProvider();
      let created = false;
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...github,
          createChangeRequest: (input) =>
            github.createChangeRequest(input).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  created = true;
                }),
              ),
            ),
          listChangeRequests: (input) =>
            created
              ? Effect.fail(
                  new SourceControlProviderFailure({
                    provider: github.kind,
                    operation: "listChangeRequests",
                    cwd: input.cwd,
                    detail: "GitHub API rate limit exceeded.",
                  }),
                )
              : github.listChangeRequests(input),
        },
      });

      const result = yield* runStackedAction(manager, { cwd: repoDir, action: "create_pr" });

      expect(created).toBe(true);
      expect(result.pr).toMatchObject({
        status: "created",
        headBranch: "feature/lookup-after-create",
      });
      expect(result.pr.url).toBeUndefined();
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

  it.effect("matches a host's mounted heads without confusing forks sharing a branch", () =>
    Effect.sync(() => {
      // A host that serves repositories below a mount names them without it.
      const repositoryNameFromRemoteUrl = (url: string) =>
        url.replace(/^https:\/\/[^/]+\/forgejo\//u, "").replace(/\.git$/u, "");
      for (const owner of ["maria", "reviewer"]) {
        const pr = {
          number: 42,
          title: "Greeting",
          url: "https://forgejo.example/forgejo/maria/project/pulls/42",
          baseRefName: "main",
          headRefName: "greeting",
          state: "open" as const,
          isDraft: false,
          closedAt: null,
          mergedAt: null,
          updatedAt: Option.none(),
          isCrossRepository: owner !== "maria",
          headRepositoryNameWithOwner: `${owner}/project`,
          headRepositoryOwnerLogin: owner,
        };
        const repository = GitManager.parseRepositoryNameWithOwnerFromRemoteUrl(
          `https://forgejo.example/forgejo/${owner}/project.git`,
          { repositoryNameFromRemoteUrl },
        );
        expect(repository).toBe(`${owner}/project`);
        const context = {
          headBranch: "greeting",
          headRepositoryNameWithOwner: repository,
          headRepositoryOwnerLogin: repository?.split("/")[0] ?? null,
          isCrossRepository: owner !== "maria",
        };
        expect(GitManager.matchesBranchHeadContext(pr, context)).toBe(true);
        expect(
          GitManager.matchesBranchHeadContext(pr, {
            ...context,
            headRepositoryNameWithOwner: "other/project",
            headRepositoryOwnerLogin: "other",
          }),
        ).toBe(false);
      }
      expect(
        GitManager.parseRepositoryNameWithOwnerFromRemoteUrl(
          "https://gitlab.example/group/maria/project.git",
          {},
        ),
      ).toBe("group/maria/project");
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

  it.effect("matches a same-repo PR when the remote URL still uses a renamed repository slug", () =>
    Effect.sync(() => {
      // origin is https://github.com/octo/old-name; GitHub lists the PR under the current name.
      const headContext = {
        headBranch: "feature/renamed",
        headRepositoryNameWithOwner: "octo/old-name",
        headRepositoryOwnerLogin: "octo",
        isCrossRepository: false,
      };

      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 169,
            title: "Draft PR",
            url: "https://github.com/octo/new-name/pull/169",
            baseRefName: "main",
            headRefName: "feature/renamed",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: false,
            headRepositoryNameWithOwner: "octo/new-name",
            headRepositoryOwnerLogin: "octo",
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

  it.effect("create_pr sends bounded checks to the model and omits rolled-back runs", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "-b", "feature/thread-context"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "thread-context.txt"), "context\n");
      yield* runGit(repoDir, ["add", "thread-context.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "Thread context"]);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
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
      let generatedThreadContext: string | undefined;
      let generatedPrompt = "";
      const writer = fromRunner("test", (request) => {
        generatedPrompt = request.prompt;
        return decodeJsonReply(request, "test", '{"title":"Thread context","body":"Body"}');
      });

      const { manager } = yield* makeManager({
        textGeneration: {
          generatePrContent: (input) => {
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
            {
              ...itemBase(8, completedRun.id),
              type: "reasoning" as const,
              text: "Unreadable reasoning",
              streaming: false,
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
          // The digest decodes only history rows, so a bad tool or reasoning body cannot drop it.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
            WHERE turn_item_id = ${itemBase(8, completedRun.id).id}
          `.pipe(Effect.orDie);
        }),
      });

      yield* manager.runStackedAction({
        actionId: "test-action-id",
        cwd: repoDir,
        action: "create_pr",
        threadId,
      });

      expect(generatedPrompt).toContain("Command: vp test run\nExit code: 0");
      expect(generatedPrompt).toContain("Tests 12 passed");
      expect(generatedPrompt).toContain("Make the PR writer see the thread");
      expect(generatedPrompt).toContain("Command: vp lint\nExit code: 1");
      expect(generatedPrompt).toContain("2 lint errors");
      expect(generatedPrompt).toContain(`Exit code: 0\n[truncated]\n${"b".repeat(1_999)}`);
      expect(generatedPrompt).toContain(`Exit code: 0\n[truncated]\n😀${"c".repeat(1_998)}`);
      expect(generatedPrompt.isWellFormed()).toBe(true);
      expect(generatedPrompt).not.toContain("vp run abandoned");
      expect(generatedPrompt).not.toContain("abandoned output");
      expect(Buffer.byteLength(generatedThreadContext ?? "")).toBeLessThanOrEqual(16_000);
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
    readonly forkedFrom?: { readonly threadId: ThreadId; readonly runId: RunId };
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
        lineage: input.forkedFrom
          ? {
              parentThreadId: input.forkedFrom.threadId,
              relationshipToParent: "fork",
              rootThreadId: input.forkedFrom.threadId,
            }
          : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: input.forkedFrom ? { type: "run", ...input.forkedFrom } : null,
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

  it.effect("create_pr credits the models a fork inherited its history from", () =>
    Effect.gen(function* () {
      const sourceThreadId = ThreadId.make("thread:pr-fork-source");
      const forkThreadId = ThreadId.make("thread:pr-fork");
      const prompt = yield* createPrPrompt(
        (worktreePath) =>
          Effect.gen(function* () {
            yield* seedPrThread({
              threadId: sourceThreadId,
              worktreePath,
              runs: [
                {
                  modelSelection: {
                    instanceId: claudeWorkProvider.instanceId,
                    model: "claude-opus-5-5",
                  },
                  text: "Implement the thread model file",
                },
              ],
            });
            yield* seedPrThread({
              threadId: forkThreadId,
              worktreePath,
              forkedFrom: {
                threadId: sourceThreadId,
                runId: RunId.make(`run:${sourceThreadId}:1`),
              },
              runs: [
                {
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-6.2",
                  },
                  text: "Review the change",
                },
              ],
            });
            // Rolling the source back afterwards leaves the work the fork inherited in place.
            const store = yield* ProjectionStore.ProjectionStoreV2;
            const [sourceRun] = (yield* store.getThreadRecords(sourceThreadId, ["runs"])).runs;
            yield* store.apply({
              id: EventId.make(`event:${sourceThreadId}:rollback`),
              type: "run.updated",
              threadId: sourceThreadId,
              runId: sourceRun!.id,
              occurredAt: sourceRun!.requestedAt,
              payload: { ...sourceRun!, status: "rolled_back" },
            });
          }),
        forkThreadId,
      );

      expect(prompt).toContain("Implement the thread model file");
      expect(prompt).toContain('- model "claude-opus-5-5", harness Claude\n');
      expect(prompt).toContain('- model "gpt-6.2", harness Codex\n');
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

  describe("createPullRequest and the repository's push hooks", () => {
    /** A feature branch with one unpushed commit, and hooks kept in the checkout as husky does. */
    const hookedRepo = Effect.fn(function* (
      host: Pick<FakeProviderScenario, "privateRemote" | "onPrivateRemote"> = {},
    ) {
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
        providerScenario: { ...host, prListSequence: [[], [], [], []] },
      });
      const create = (pushHooks?: { readonly approvedDigest: string | null } | "off") =>
        manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          pushHooks,
          ...(host.privateRemote === undefined ? {} : { private: true }),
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
      return { repoDir, remoteDir, writeHook, hooksRun, pushed, create, refused };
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

    it.effect(
      "a private push refused for its hooks leaves the branch's push remote as it was",
      () =>
        Effect.gen(function* () {
          const companionDir = yield* createBareRemote();
          // The hook is edited after the early look, so the refusal comes as the push would start.
          const late = { edit: () => {} };
          const repo = yield* hookedRepo({
            privateRemote: { url: companionDir, repository: "pingdotgg/codething-mvp.private" },
            onPrivateRemote: () => late.edit(),
          });
          const pushRemote = runGit(repo.repoDir, ["config", "--list"]).pipe(
            Effect.map(
              (result) =>
                result.stdout
                  .split("\n")
                  .find((line) => line.startsWith("branch.feature/hooked.pushremote="))
                  ?.split("=")[1] ?? null,
            ),
          );
          const companionHeads = runGit(repo.repoDir, ["ls-remote", "--heads", companionDir]).pipe(
            Effect.map((result) => result.stdout.trim()),
          );
          repo.writeHook("pre-push");
          const first = yield* repo.refused({ approvedDigest: null });
          expect(yield* pushRemote).toBeNull();

          late.edit = () => repo.writeHook("pre-push", "edited");
          const second = yield* repo.refused({ approvedDigest: first.digest });
          expect(second.digest).not.toBe(first.digest);
          expect(yield* pushRemote).toBeNull();

          // One the person had set is put back.
          yield* runGit(repo.repoDir, ["config", "branch.feature/hooked.pushRemote", "origin"]);
          late.edit = () => repo.writeHook("pre-push", "edited again");
          yield* repo.refused({ approvedDigest: second.digest });
          expect(yield* pushRemote).toBe("origin");
          expect(yield* companionHeads).toBe("");
          expect(repo.hooksRun()).toEqual([]);

          // A push that starts keeps the companion as where the branch goes.
          late.edit = () => {};
          const third = yield* repo.refused({ approvedDigest: null });
          yield* repo.create({ approvedDigest: third.digest });
          expect(yield* pushRemote).toBe("pingdotgg");
          expect(yield* companionHeads).toContain("refs/heads/feature/hooked");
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

    // The remote's own hook runs while the push is under way, long after the hooks were read.
    const addsHookDuringPush = (repo: { readonly repoDir: string; readonly remoteDir: string }) => {
      const late = NodePath.join(repo.repoDir, ".husky", "reference-transaction");
      const ran = NodePath.join(
        repo.repoDir,
        "..",
        `late-hook-ran-${NodePath.basename(repo.repoDir)}`,
      );
      NodeFS.writeFileSync(
        NodePath.join(repo.remoteDir, "hooks", "pre-receive"),
        `#!/bin/sh\nprintf '#!/bin/sh\\necho late >> "%s"\\n' '${ran}' > '${late}'\nchmod +x '${late}'\n`,
        { mode: 0o755 },
      );
      return () => NodeFS.existsSync(ran);
    };

    it.effect("a hook that appears after the push starts does not run", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        const lateHookRan = addsHookDuringPush(repo);
        // No hook to run, so no approval is needed.
        yield* repo.create({ approvedDigest: null });
        expect(yield* repo.pushed).toBe(true);
        expect(
          NodeFS.existsSync(NodePath.join(repo.repoDir, ".husky", "reference-transaction")),
        ).toBe(true);
        expect(lateHookRan()).toBe(false);
      }),
    );

    it.effect("the same late hook runs for a caller that needs no approval", () =>
      Effect.gen(function* () {
        const repo = yield* hookedRepo();
        const lateHookRan = addsHookDuringPush(repo);
        yield* repo.create();
        expect(lateHookRan()).toBe(true);
      }),
    );
  });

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
      expect(yield* open().pipe(Effect.flip)).toMatchObject({
        cause: { detail: "Current branch has not been pushed. Push before creating a PR." },
      });
      const localHead = (yield* runGit(cwd, ["rev-parse", "HEAD"])).stdout.trim();
      expect((yield* runGit(cwd, ["ls-remote", pushRemote, headRef])).stdout.trim()).toBe(
        `${localHead}\t${headRef}`,
      );

      yield* runGit(cwd, ["push", fetchRemote, `refs/heads/main:${headRef}`]);
      expect(yield* open().pipe(Effect.flip)).toMatchObject({
        cause: {
          detail:
            "The remote branch points to a different commit. Push before opening the pull request.",
        },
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
          summary: () => Effect.succeed({ isDraft: false } as never),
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
      expect(otherBase.providerCalls).not.toContainEqual({ operation: "getDefaultBranch" });
      expect(created(otherBase.providerCalls)).toMatchObject([{ baseRefName: "develop" }]);
      expect(otherBase.providerCalls).toContainEqual({
        operation: "listChangeRequests",
        headSelector: "feature/unpushed",
        state: "open",
        limit: 20,
      });
      expect(otherBaseActions).toEqual([]);

      // A host that refuses duplicates is asked to open the PR first. Its refusal returns the open
      // PR into that base, or stands when there is none.
      const { service: listing, calls: refusedCalls } = createFakeSourceControlProvider({
        prListOtherwise: [open],
      });
      const refusing = yield* makeManager({
        sourceControlProvider: {
          ...listing,
          refusesDuplicateChangeRequests: true,
          createChangeRequest: (input) =>
            listing.createChangeRequest(input).pipe(
              Effect.andThen(
                Effect.fail(
                  new SourceControlProviderFailure({
                    provider: listing.kind,
                    operation: "createChangeRequest",
                    cwd: input.cwd,
                    detail: "Refused.",
                  }),
                ),
              ),
            ),
        },
      });
      const createInto = (baseBranch?: string) =>
        refusing.manager.createPullRequest({
          cwd: repoDir,
          projectId: ProjectId.make("project-1"),
          title: "Feature",
          body: "Body",
          baseBranch,
        });
      expect(yield* createInto("main")).toMatchObject({ status: "opened_existing", number: 7 });
      expect(refusedCalls.map((call) => call.operation)).toEqual([
        "createChangeRequest",
        "listChangeRequests",
      ]);
      expect(yield* Effect.flip(createInto("develop"))).toMatchObject({
        cause: { operation: "createChangeRequest", detail: "Refused." },
      });
      // Without a base any open PR is the one, which the host would not refuse to duplicate.
      refusedCalls.length = 0;
      expect(yield* createInto()).toMatchObject({ status: "opened_existing", number: 7 });
      expect(created(refusedCalls)).toEqual([]);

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

      // A host claiming draft creation that still opens a non-draft PR falls through to draftOpened
      // and surfaces notDrafted instead of staying silent.
      const nonDraftCreated = yield* makeManager({
        providerScenario: {
          prListSequence: [[], [{ ...open, isDraft: false }]],
          createsDraftChangeRequests: true,
        },
        pullRequests: {
          runAction: () =>
            Effect.fail(
              new PullRequestOperationError({
                operation: "runAction",
                detail: "This Forgejo server does not treat the WIP title prefix as a draft.",
              }),
            ),
        },
      });
      expect(
        yield* nonDraftCreated.manager.createPullRequest({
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
        isDraft: false,
        notDrafted: expect.stringContaining("does not treat the WIP title prefix as a draft"),
      });

      const repairedDraft = yield* makeManager({
        providerScenario: {
          prListSequence: [[], [{ ...open, isDraft: false }]],
          createsDraftChangeRequests: true,
        },
        pullRequests: {
          runAction: () => Effect.undefined,
        },
      });
      expect(
        yield* repairedDraft.manager.createPullRequest({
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
        isDraft: true,
      });

      // A new PR asked for as a draft is opened as one, never ready first.
      const newActions: Array<PullRequestActionInput> = [];
      const fresh = yield* makeManager({
        providerScenario: { prListSequence: [[], [open]] },
        pullRequests: {
          summary: () => Effect.succeed({ isDraft: false } as never),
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
            Effect.fail(
              new SourceControlProviderFailure({
                provider: github.kind,
                operation: "listChangeRequests",
                cwd: input.cwd,
                detail:
                  "GitHub API rate limit exceeded. Requests resume at 2026-11-30 18:05:00 UTC.",
              }),
            ),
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

      // The upstream still resolves, but it no longer points to a commit Git can compare.
      yield* runGit(repoDir, [
        "update-ref",
        "refs/remotes/origin/feature/unpushed",
        "HEAD:README.md",
      ]);
      expect(yield* createLimited).toMatchObject({
        _tag: "GitCommandError",
        detail: "Could not compare feature/unpushed with origin/feature/unpushed.",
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

  it.effect(
    "preserves a local worktree PR base that shadows a remote ref, including legacy bases",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const upstreamDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["remote", "add", "upstream", upstreamDir]);
        yield* runGit(repoDir, ["checkout", "-b", "release"]);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
        NodeFS.writeFileSync(NodePath.join(repoDir, "remote.txt"), "remote-only work\n");
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".github/pull_request_template.md"),
          "Remote release template",
        );
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Remote release commit"]);
        yield* runGit(repoDir, ["push", "upstream", "release"]);

        yield* runGit(repoDir, ["checkout", "-b", "upstream/release", "main"]);
        NodeFS.mkdirSync(NodePath.join(repoDir, ".github"));
        NodeFS.writeFileSync(NodePath.join(repoDir, "local.txt"), "local-base work\n");
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".github/pull_request_template.md"),
          "Local branch template",
        );
        yield* runGit(repoDir, ["add", "."]);
        yield* runGit(repoDir, ["commit", "-m", "Local base commit"]);
        yield* runGit(repoDir, ["push", "upstream", "refs/heads/upstream/release"]);
        yield* runGit(repoDir, ["push", "origin", "refs/heads/upstream/release"]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = NodePath.join(yield* makeTempDir("t3code-git-worktrees-"), "feature");
        yield* driver.createWorktree({
          cwd: repoDir,
          path: worktreePath,
          refName: "refs/heads/upstream/release",
          newRefName: "feature/from-local",
          baseRefName: "refs/heads/upstream/release",
        });
        NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "feature work\n");
        yield* runGit(worktreePath, ["add", "feature.txt"]);
        yield* runGit(worktreePath, ["commit", "-m", "Feature commit"]);
        yield* runGit(worktreePath, ["push", "-u", "origin", "feature/from-local"]);

        const generatedInputs: TextGeneration.PrContentGenerationInput[] = [];
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: { prListSequence: [[], [], [], []] },
          textGeneration: {
            generatePrContent: (input) => {
              generatedInputs.push(input);
              return Effect.succeed({ title: "Feature PR", body: "Feature body" });
            },
          },
        });
        const result = yield* runStackedAction(manager, { cwd: worktreePath, action: "create_pr" });
        expect(result.pr.status).toBe("created");

        // A branch created outside T3 has only gh's legacy short base setting.
        yield* runGit(worktreePath, ["checkout", "-b", "feature/legacy-local-base"]);
        yield* runGit(worktreePath, [
          "config",
          "branch.feature/legacy-local-base.gh-merge-base",
          "upstream/release",
        ]);
        yield* runGit(worktreePath, ["push", "-u", "origin", "feature/legacy-local-base"]);
        const legacyResult = yield* runStackedAction(manager, {
          cwd: worktreePath,
          action: "create_pr",
        });
        expect(legacyResult.pr.status).toBe("created");
        expect(generatedInputs).toHaveLength(2);
        for (const generated of generatedInputs) {
          expect.soft(generated.baseBranch).toBe("upstream/release");
          expect.soft(generated.commitSummary.trim()).toMatch(/^[a-f0-9]+ Feature commit$/);
          expect.soft(generated.diffSummary).toContain("feature.txt");
          expect.soft(generated.diffSummary).toContain("1 file changed, 1 insertion(+)");
          expect.soft(generated.diffPatch).toContain("+feature work");
          expect.soft(generated.diffPatch).not.toContain("local-base work");
          expect.soft(generated.diffPatch).not.toContain("remote-only work");
          expect.soft(generated.diffPatch).not.toContain("pull_request_template.md");
          expect.soft(generated.changeRequestTemplate).toBe("Local branch template");
        }
        expect.soft(created(providerCalls)).toEqual([
          { baseRefName: "upstream/release", headSelector: "feature/from-local" },
          { baseRefName: "upstream/release", headSelector: "feature/legacy-local-base" },
        ]);
      }),
  );

  it.effect.each(["main", "release/1.2"])(
    "generates PR content from branch changes when the remote base advances (%s)",
    (baseBranch) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        yield* runGit(repoDir, ["branch", "-m", baseBranch]);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", baseBranch]);
        yield* runGit(remoteDir, [
          "--git-dir=.",
          "symbolic-ref",
          "HEAD",
          `refs/heads/${baseBranch}`,
        ]);

        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = NodePath.join(yield* makeTempDir("t3code-git-worktrees-"), "feature");
        yield* driver.createWorktree({
          cwd: repoDir,
          path: worktreePath,
          refName: baseBranch,
          newRefName: "feature/remote-base",
          baseRefName: baseBranch,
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
        yield* runGit(peerDir, ["push", "origin", baseBranch]);

        NodeFS.writeFileSync(NodePath.join(peerDir, "later-main.txt"), "unrelated\n");
        yield* runGit(peerDir, ["add", "later-main.txt"]);
        yield* runGit(peerDir, ["commit", "-m", "Later main commit"]);
        yield* runGit(peerDir, ["push", "origin", baseBranch]);
        yield* runGit(worktreePath, ["fetch", "origin"]);
        yield* runGit(worktreePath, ["rebase", `origin/${baseBranch}`]);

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
        expect.soft(generated.baseBranch).toBe(baseBranch);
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
            (call) =>
              call.baseRefName === baseBranch && call.headSelector === "feature/remote-base",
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

  it.effect.each(["github", "gitlab", "bitbucket"] as const)(
    "creates fork requests with provider-specific source identity (%s)",
    (kind) =>
      Effect.gen(function* () {
        const sourceRepository =
          kind === "gitlab" ? "octocat/subgroup/renamed-fork" : "octocat/renamed-fork";
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
        // A lone remote would be treated as the base repository.
        yield* runGit(repoDir, [
          "remote",
          "add",
          "origin",
          `git@${kind}.com:pingdotgg/codething-mvp.git`,
        ]);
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

  it.effect("commit_push_pr publishes the default branch to the push remote's fork", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const originDir = yield* createBareRemote();
      const forkDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
      yield* runGit(repoDir, ["push", "fork", "main"]);
      yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);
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
      const readOriginMain = runGit(repoDir, ["ls-remote", "origin", "refs/heads/main"]).pipe(
        Effect.map((output) => output.stdout),
      );
      const originBefore = yield* readOriginMain;
      NodeFS.writeFileSync(NodePath.join(repoDir, "change.txt"), "change\n");

      const { manager, providerCalls } = yield* makeManager({
        providerScenario: {
          defaultBranch: "main",
          prListSequenceByHeadSelector: {
            "octocat:main": [
              [],
              [
                {
                  number: 189,
                  title: "Contribute from main",
                  url: "https://github.com/pingdotgg/codething-mvp/pull/189",
                  baseRefName: "main",
                  headRefName: "main",
                  state: "open",
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "octocat/codething-mvp",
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
      expect(yield* readOriginMain).toBe(originBefore);
      expect(
        created(providerCalls).some(
          (call) => call.baseRefName === "main" && call.headSelector === "octocat:main",
        ),
      ).toBe(true);
    }),
  );

  it.effect(
    "create_pr publishes to the push remote when the tracked upstream already has HEAD",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["remote", "add", "fork", forkDir]);
        yield* runGit(repoDir, ["checkout", "-b", "topic"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "changes.txt"), "change\n");
        yield* runGit(repoDir, ["add", "changes.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Topic change"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "topic"]);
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

        const { manager, providerCalls } = yield* makeManager();
        const result = yield* runStackedAction(manager, {
          cwd: repoDir,
          action: "create_pr",
        });

        expect(result.push).toMatchObject({ status: "pushed", upstreamBranch: "fork/topic" });
        expect(result.pr.status).toBe("created");
        expect(
          yield* runGit(forkDir, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
        ).toMatchObject({
          stdout: "Topic change\n",
        });
        expect(created(providerCalls)).toEqual([
          { baseRefName: "main", headSelector: "octocat:topic" },
        ]);
        expect(yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).toMatchObject({
          stdout: "origin/topic\n",
        });
      }),
  );

  it.effect("rejects push/pr actions from detached HEAD", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["checkout", "--detach", "HEAD"]);

      const { manager } = yield* makeManager();
      const errorMessage = yield* runStackedAction(manager, {
        cwd: repoDir,
        action: "commit_push",
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
      expect(errorMessage).toContain("detached HEAD");
    }),
  );

  it.effect.each([
    { mode: "local", repositoryType: "same repo" },
    { mode: "local", repositoryType: "fork" },
    { mode: "worktree", repositoryType: "same repo" },
    { mode: "worktree", repositoryType: "fork" },
  ] as const)(
    "checks out same-named repositories on the pull request host ($mode, $repositoryType)",
    ({ mode, repositoryType }) =>
      Effect.gen(function* () {
        const isCrossRepository = repositoryType === "fork";
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        // The checkout is on github.com, which also has a same-named repository,
        // and the pull request is on another host. Clone lookups that fall back
        // to the checkout's host find the github.com repository.
        const enterpriseRemote = yield* createBareRemote();
        const defaultHostRemote = yield* createBareRemote();
        const host = "github.enterprise.test";
        const repository = isCrossRepository ? "fork/repo" : "owner/base";
        const cloneUrl = `https://${host}/${repository}.git`;
        yield* runGit(repoDir, ["remote", "add", "origin", defaultHostRemote]);
        yield* runGit(repoDir, ["push", "origin", "main", "main:feature/host"]);
        yield* runGit(repoDir, ["push", enterpriseRemote, "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/host"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "host.txt"), "enterprise head\n");
        yield* runGit(repoDir, ["add", "host.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Enterprise head"]);
        const expectedHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["push", enterpriseRemote, "feature/host"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        if (mode === "worktree") {
          yield* runGit(repoDir, ["branch", "-D", "feature/host"]);
        }
        yield* configureVisibleRemoteUrlWithLocalRewrite(
          repoDir,
          "origin",
          "https://github.com/owner/base.git",
          defaultHostRemote,
        );
        yield* runGit(repoDir, ["config", `url.${enterpriseRemote}.insteadOf`, cloneUrl]);
        const defaultCloneUrl = `https://github.com/${repository}.git`;
        yield* runGit(repoDir, [
          "config",
          "--add",
          `url.${defaultHostRemote}.insteadOf`,
          defaultCloneUrl,
        ]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 42,
              title: "Enterprise head",
              url: `https://${host}/owner/base/pull/42`,
              baseRefName: "main",
              headRefName: "feature/host",
              state: "open",
              isCrossRepository,
              headRepositoryNameWithOwner: repository,
              headRepositoryOwnerLogin: isCrossRepository ? "fork" : "owner",
            },
            repositoryCloneUrls: {
              [repository]: { url: defaultCloneUrl, sshUrl: defaultCloneUrl },
              [`${host}/${repository}`]: { url: cloneUrl, sshUrl: cloneUrl },
            },
          },
        });
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "42",
          mode,
        });
        const checkoutDir = result.worktreePath ?? repoDir;
        const upstreamRemote = (yield* runGit(checkoutDir, [
          "config",
          `branch.${result.branch}.remote`,
        ])).stdout.trim();
        const upstreamUrl = (yield* runGit(checkoutDir, [
          "config",
          `remote.${upstreamRemote}.url`,
        ])).stdout.trim();
        const head = (yield* runGit(checkoutDir, ["rev-parse", "HEAD"])).stdout.trim();
        expect({ upstreamUrl, head }).toEqual({ upstreamUrl: cloneUrl, head: expectedHead });
        expect(NodeFS.readFileSync(NodePath.join(checkoutDir, "host.txt"), "utf8")).toBe(
          "enterprise head\n",
        );
      }),
  );

  it.effect.each([
    { mode: "local", url: "malformed pull request URL" },
    { mode: "worktree", url: "malformed pull request URL" },
    { mode: "local", url: "file:///owner/base/pull/42" },
    { mode: "worktree", url: "file:///owner/base/pull/42" },
  ] as const)(
    "checks out pull requests with hostless URLs using the default host ($mode, $url)",
    ({ mode, url }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        const cloneUrl = "https://github.com/fork/repo.git";
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/malformed-url"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "fork.txt"), "fork head\n");
        yield* runGit(repoDir, ["add", "fork.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Fork head"]);
        const expectedHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["push", forkDir, "feature/malformed-url"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        if (mode === "worktree") {
          yield* runGit(repoDir, ["branch", "-D", "feature/malformed-url"]);
        }
        yield* runGit(repoDir, ["config", `url.${forkDir}.insteadOf`, cloneUrl]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 42,
              title: "Fork head",
              url,
              baseRefName: "main",
              headRefName: "feature/malformed-url",
              state: "open",
              isCrossRepository: true,
              headRepositoryNameWithOwner: "fork/repo",
              headRepositoryOwnerLogin: "fork",
            },
            repositoryCloneUrls: {
              "fork/repo": { url: cloneUrl, sshUrl: cloneUrl },
            },
          },
        });
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "42",
          mode,
        });
        const checkoutDir = result.worktreePath ?? repoDir;
        const upstreamRemote = (yield* runGit(checkoutDir, [
          "config",
          `branch.${result.branch}.remote`,
        ])).stdout.trim();
        const upstreamUrl = (yield* runGit(checkoutDir, [
          "config",
          `remote.${upstreamRemote}.url`,
        ])).stdout.trim();
        const head = (yield* runGit(checkoutDir, ["rev-parse", "HEAD"])).stdout.trim();
        expect({ upstreamUrl, head }).toEqual({ upstreamUrl: cloneUrl, head: expectedHead });
        expect(NodeFS.readFileSync(NodePath.join(checkoutDir, "fork.txt"), "utf8")).toBe(
          "fork head\n",
        );
      }),
  );

  const setUpLocalCheckoutPullRequest = Effect.fnUntraced(function* (
    reportedHead: (pullHead: string) => string | undefined = (pullHead) => pullHead,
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
    const headSha = reportedHead(pullHead);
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
          ...(headSha === undefined ? {} : { headSha }),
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
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest(
          (head) => head,
          false,
          gate,
        );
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

  it.effect.each([false, true])(
    "local PR checkout refuses and preserves tracked edits (staged: %s)",
    (staged) =>
      Effect.gen(function* () {
        const { repoDir, manager, providerCalls, firstCommit } =
          yield* setUpLocalCheckoutPullRequest();
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "my unsaved edit\n");
        if (staged) {
          yield* runGit(repoDir, ["add", "README.md"]);
        }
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
        expect(providerCalls.some((call) => call.operation === "checkoutChangeRequest")).toBe(
          false,
        );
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

  it.effect("local PR checkout fast-forwards a branch the host's checkout only switched to", () =>
    Effect.gen(function* () {
      // Like Bitbucket or Forgejo without `force`: the existing branch is checked out as it was.
      const { repoDir, manager, firstCommit, pullHead } = yield* setUpLocalCheckoutPullRequest(
        (head) => head.slice(0, 12),
        false,
      );
      yield* runGit(repoDir, ["checkout", "main"]);
      expect((yield* runGit(repoDir, ["rev-parse", "feature/pr-safe"])).stdout.trim()).toBe(
        firstCommit,
      );

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "91",
        mode: "local",
      });

      expect(result).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: true });
      expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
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

  it.effect.each([undefined, "0".repeat(40)])(
    "local PR checkout cannot confirm an unavailable provider head (%s)",
    (reportedHead) =>
      Effect.gen(function* () {
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPullRequest(
          () => reportedHead,
        );
        yield* runGit(repoDir, ["checkout", "main"]);

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "91",
          mode: "local",
        });

        expect((yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
        expect(result.isOnPullRequestHead).toBe(false);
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

  it.effect(
    "restores same-repository upstream tracking when provider omits head repository metadata",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-local-no-head-repo"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "no-head-repo.txt"), "upstream\n");
        yield* runGit(repoDir, ["add", "no-head-repo.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local PR branch without repo metadata"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-local-no-head-repo"]);
        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["branch", "-D", "feature/pr-local-no-head-repo"]);
        yield* runGit(repoDir, [
          "update-ref",
          "-d",
          "refs/remotes/origin/feature/pr-local-no-head-repo",
        ]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 66,
              title: "Local upstream PR without repo metadata",
              url: "https://github.com/pingdotgg/codething-mvp/pull/66",
              baseRefName: "main",
              headRefName: "feature/pr-local-no-head-repo",
              state: "open",
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "66",
          mode: "local",
        });

        expect(result.worktreePath).toBeNull();
        expect(result.branch).toBe("feature/pr-local-no-head-repo");
        expect(
          (yield* runGit(repoDir, ["rev-parse", "--abbrev-ref", "@{upstream}"])).stdout.trim(),
        ).toBe("origin/feature/pr-local-no-head-repo");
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

  it.effect.each([{ blocker: null }, { blocker: "t3code" }, { blocker: "t3code/pr-81" }])(
    "preserves fork upstream tracking when preparing a worktree PR thread (local branch $blocker)",
    ({ blocker }) =>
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
        const mainHead = (yield* runGit(repoDir, ["rev-parse", "main"])).stdout.trim();
        // A local branch owning a parent of the generated `t3code/pr-<n>/<head>` ref must not block checkout.
        if (blocker !== null) yield* runGit(repoDir, ["branch", blocker]);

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
        if (blocker !== null) {
          expect(
            (yield* runGit(repoDir, ["rev-parse", `refs/heads/${blocker}`])).stdout.trim(),
          ).toBe(mainHead);
        }
      }),
  );

  it.effect.each([
    { headRef: "kept", sourceBranch: "advanced", opens: true },
    { headRef: "expired", sourceBranch: "at the head", opens: true },
    { headRef: "expired", sourceBranch: "advanced", opens: true },
    { headRef: "expired", sourceBranch: "rewritten", opens: false },
  ] as const)(
    "starts a closed fork PR worktree at the recorded head (head ref $headRef, source branch $sourceBranch)",
    ({ headRef, sourceBranch, opens }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const originDir = yield* createBareRemote();
        const forkDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        // The author's clone, so this repository holds none of the pull request's commits.
        const authorDir = yield* makeTempDir("t3code-git-author-");
        yield* initRepo(authorDir);
        yield* runGit(authorDir, ["checkout", "-b", "feature/pr-closed"]);
        NodeFS.writeFileSync(NodePath.join(authorDir, "closed.txt"), "closed\n");
        yield* runGit(authorDir, ["add", "closed.txt"]);
        yield* runGit(authorDir, ["commit", "-m", "Head at closure"]);
        const headSha = (yield* runGit(authorDir, ["rev-parse", "HEAD"])).stdout.trim();
        if (headRef === "kept") {
          yield* runGit(authorDir, ["push", originDir, "HEAD:refs/pull/82/head"]);
        }
        if (sourceBranch !== "at the head") {
          NodeFS.writeFileSync(NodePath.join(authorDir, "closed.txt"), "later\n");
          yield* runGit(authorDir, [
            "commit",
            "-a",
            ...(sourceBranch === "rewritten" ? ["--amend"] : []),
            "-m",
            "Pushed after closure",
          ]);
        }
        yield* runGit(authorDir, ["push", forkDir, "feature/pr-closed"]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 82,
              title: "Closed fork PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/82",
              baseRefName: "main",
              headRefName: "feature/pr-closed",
              state: "closed",
              headSha,
              isCrossRepository: true,
              headRepositoryNameWithOwner: "octocat/codething-mvp",
              headRepositoryOwnerLogin: "octocat",
            },
            repositoryCloneUrls: {
              "octocat/codething-mvp": { url: forkDir, sshUrl: forkDir },
            },
          },
        });

        const preparing = preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "82",
          mode: "worktree",
        });

        if (!opens) {
          yield* Effect.flip(preparing);
          expect((yield* runGit(repoDir, ["branch", "--list", "t3code/*"])).stdout).toBe("");
          return;
        }
        const prepared = yield* preparing;
        expect(prepared.isOnPullRequestHead).toBe(true);
        expect(
          (yield* runGit(prepared.worktreePath as string, ["rev-parse", "HEAD"])).stdout.trim(),
        ).toBe(headSha);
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
    { localBranch: "deleted-worktree", expectedHead: "pull request", isOnPullRequestHead: true },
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

        const prepare = preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "88",
          mode: "worktree",
        });
        const unmountedPath = NodePath.join(yield* makeTempDir("t3code-git-manager-"), "unmounted");
        if (localBranch === "deleted-worktree") {
          const deleted = yield* prepare;
          NodeFS.rmSync(deleted.worktreePath as string, { recursive: true });
          yield* runGit(repoDir, ["worktree", "add", "-b", "unmounted", unmountedPath]);
          NodeFS.renameSync(unmountedPath, `${unmountedPath}-away`);
        }
        const preparing = yield* Effect.forkChild(prepare);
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
        if (localBranch === "deleted-worktree") {
          NodeFS.renameSync(`${unmountedPath}-away`, unmountedPath);
          expect((yield* runGit(unmountedPath, ["branch", "--show-current"])).stdout.trim()).toBe(
            "unmounted",
          );
        }
      }),
  );

  it.effect.each(["adds", "removes"] as const)(
    "checks out the submodules of the head an existing PR branch moves onto (head %s one)",
    (headChange) =>
      Effect.gen(function* () {
        const submoduleDir = yield* makeTempDir("t3code-git-submodule-");
        yield* initRepo(submoduleDir);
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-existing"]);
        if (headChange === "removes") {
          yield* runGit(repoDir, ["submodule", "add", submoduleDir, "shared"]);
          yield* runGit(repoDir, ["commit", "-m", "Add shared submodule"]);
        }
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-existing"]);
        yield* runGit(repoDir, ["checkout", "-b", "author-push"]);
        if (headChange === "adds") {
          yield* runGit(repoDir, ["submodule", "add", submoduleDir, "shared"]);
          yield* runGit(repoDir, ["commit", "-m", "Add shared submodule"]);
        } else {
          yield* runGit(repoDir, ["rm", "shared"]);
          yield* runGit(repoDir, ["commit", "-m", "Remove shared submodule"]);
        }
        yield* runGit(repoDir, ["push", "origin", "author-push:feature/pr-existing"]);
        const pullHead = (yield* runGit(repoDir, ["rev-parse", "author-push"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 89,
              title: "Submodule PR",
              headSha: pullHead,
              url: "https://github.com/pingdotgg/codething-mvp/pull/89",
              baseRefName: "main",
              headRefName: "feature/pr-existing",
              state: "open",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "pingdotgg/codething-mvp",
              headRepositoryOwnerLogin: "pingdotgg",
            },
            repositoryCloneUrls: {
              "pingdotgg/codething-mvp": { url: remoteDir, sshUrl: remoteDir },
            },
          },
        });

        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "89",
          mode: "worktree",
        });

        const worktreePath = result.worktreePath as string;
        expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(pullHead);
        expect(NodeFS.existsSync(NodePath.join(worktreePath, "shared", "README.md"))).toBe(
          headChange === "adds",
        );
        expect((yield* runGit(worktreePath, ["status", "--porcelain"])).stdout).toBe("");
        expect(result).toMatchObject({ isOnPullRequestHead: true });
      }).pipe(
        // Git refuses `file:` submodule transports by default (CVE-2022-39253) and ignores
        // repo-level config for it, so a local fixture needs the env allowance.
        (effect) =>
          Effect.flatMap(HostProcess.Environment, (env) =>
            effect.pipe(
              Effect.provideService(HostProcess.Environment, {
                ...env,
                GIT_ALLOW_PROTOCOL: "file",
              }),
            ),
          ),
      ),
  );

  it.effect.each([
    { state: "open", recordedHead: "none", expectedHead: "updated", onTarget: true },
    { state: "open", recordedHead: "stale", expectedHead: "updated", onTarget: true },
    { state: "merged", recordedHead: "stale", expectedHead: "stale", onTarget: true },
    { state: "merged", recordedHead: "missing", expectedHead: "stale", onTarget: false },
    { state: "merged", recordedHead: "none", expectedHead: "stale", onTarget: false },
  ] as const)(
    "moves a reused $state PR worktree without a head ref to the $expectedHead head (recorded head: $recordedHead)",
    ({ state, recordedHead, expectedHead, onTarget }) =>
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
        const staleHead = (yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();

        yield* runGit(repoDir, ["checkout", "-b", "author-push", "origin/feature/pr-reused-stale"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "authored.txt"), "authored\n");
        yield* runGit(repoDir, ["add", "authored.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "New PR head commit"]);
        yield* runGit(repoDir, ["push", "origin", "author-push:feature/pr-reused-stale"]);
        const updatedHead = (yield* runGit(repoDir, ["rev-parse", "author-push"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "main"]);
        const heads = { stale: staleHead, updated: updatedHead, missing: "f".repeat(40) };

        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 84,
              title: "Reused stale PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/84",
              baseRefName: "main",
              headRefName: "feature/pr-reused-stale",
              state,
              ...(recordedHead === "none" ? {} : { headSha: heads[recordedHead] }),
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
        expect(result.isOnPullRequestHead).toBe(onTarget);
        expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
          heads[expectedHead],
        );
      }),
  );

  it.effect(
    "keeps a reused open PR worktree without a head ref off an unrelated nested upstream",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "local.txt"), "local\n");
        yield* runGit(repoDir, ["add", "local.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Local PR worktree commit"]);
        const localHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "-b", "pr-head-commit", "fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "head.txt"), "head\n");
        yield* runGit(repoDir, ["add", "head.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Cached PR head commit"]);
        yield* runGit(repoDir, ["push", "origin", "pr-head-commit:fix"]);
        const prHead = (yield* runGit(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
        yield* runGit(repoDir, ["checkout", "-b", "release-fix-commit", "fix"]);
        NodeFS.writeFileSync(NodePath.join(repoDir, "release-fix.txt"), "release-fix\n");
        yield* runGit(repoDir, ["add", "release-fix.txt"]);
        yield* runGit(repoDir, ["commit", "-m", "Unrelated nested branch commit"]);
        yield* runGit(repoDir, ["push", "origin", "release-fix-commit:release/fix"]);
        yield* runGit(repoDir, ["fetch", "origin"]);
        // Delete refs/heads/fix on the remote so best-effort upstream fetch fails while cached refs remain.
        yield* runGit(repoDir, ["push", "origin", ":fix"]);
        yield* runGit(repoDir, ["update-ref", "refs/remotes/origin/fix", prHead]);
        yield* runGit(repoDir, ["checkout", "main"]);
        const worktreePath = NodePath.join(
          repoDir,
          "..",
          `pr-reused-nested-upstream-${NodePath.basename(repoDir)}`,
        );
        yield* runGit(repoDir, ["worktree", "add", worktreePath, "fix"]);
        yield* runGit(worktreePath, ["config", "branch.fix.remote", "origin"]);
        yield* runGit(worktreePath, ["config", "branch.fix.merge", "refs/heads/release/fix"]);
        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: {
              number: 85,
              title: "Nested upstream PR",
              url: "https://github.com/pingdotgg/codething-mvp/pull/85",
              baseRefName: "main",
              headRefName: "fix",
              state: "open",
            },
          },
        });
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "85",
          mode: "worktree",
        });
        expect(result.worktreePath && NodeFS.realpathSync.native(result.worktreePath)).toBe(
          NodeFS.realpathSync.native(worktreePath),
        );
        expect(result.branch).toBe("fix");
        expect(result.isOnPullRequestHead).toBe(false);
        expect((yield* runGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localHead);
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

  it.effect.each([
    { isCrossRepository: false, padding: 0 },
    { isCrossRepository: false, padding: 110 },
    { isCrossRepository: true, padding: 0 },
    { isCrossRepository: true, padding: 110 },
  ])(
    "reuses an existing PR worktree with $padding preceding matching branches (fork: $isCrossRepository)",
    ({ isCrossRepository, padding }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const remoteDir = yield* createBareRemote();
        yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
        yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
        const forkDir = isCrossRepository ? yield* createBareRemote() : null;
        if (forkDir) {
          yield* runGit(repoDir, ["remote", "add", "fork-seed", forkDir]);
          yield* runGit(repoDir, ["push", "fork-seed", "main:pr-pagination"]);
        }
        const headBranch = "pr-pagination";
        const localBranch = isCrossRepository ? "t3code/pr-78/pr-pagination" : headBranch;
        yield* runGit(repoDir, ["branch", localBranch]);
        yield* runGit(repoDir, ["push", "origin", `${localBranch}:refs/pull/78/head`]);
        const worktreePath = NodePath.join(repoDir, "existing-pr");
        yield* runGit(repoDir, ["worktree", "add", worktreePath, localBranch]);
        for (let index = 0; index < padding; index++) {
          yield* runGit(repoDir, [
            "branch",
            `a-padding-${String(index).padStart(3, "0")}/${localBranch}`,
          ]);
        }
        const git = yield* GitVcsDriver.GitVcsDriver;
        const page = yield* git.listRefs({
          cwd: repoDir,
          refKind: "local",
          query: localBranch,
          refresh: true,
        });
        expect(page.nextCursor !== null).toBe(padding > 0);
        expect(page.refs.some((ref) => ref.name === localBranch)).toBe(padding === 0);
        const { manager } = yield* makeManager({
          providerScenario: {
            repositoryCloneUrls: forkDir
              ? { "contributor/codething-mvp": { url: forkDir, sshUrl: forkDir } }
              : {},
            pullRequest: {
              number: 78,
              title: "Paginated PR worktree",
              url: "https://github.com/pingdotgg/codething-mvp/pull/78",
              baseRefName: "main",
              headRefName: headBranch,
              state: "open",
              isCrossRepository,
              ...(isCrossRepository
                ? {
                    headRepositoryNameWithOwner: "contributor/codething-mvp",
                    headRepositoryOwnerLogin: "contributor",
                  }
                : {}),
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

  it.effect("keeps another branch's upstream when a reused PR worktree switches branches", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["branch", "feature/pr-switched"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-switched"]);
      yield* runGit(repoDir, ["push", "origin", "feature/pr-switched:refs/pull/91/head"]);
      yield* runGit(repoDir, ["branch", "separate-work"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "separate-work"]);
      const worktreePath = NodePath.join(
        repoDir,
        "..",
        `pr-switched-${NodePath.basename(repoDir)}`,
      );
      yield* runGit(repoDir, ["worktree", "add", worktreePath, "feature/pr-switched"]);
      const gate = {
        // The reused worktree's upstream read, after T3 found which branch it holds.
        matches: (args: ReadonlyArray<string>) => args.join(" ").endsWith("@{upstream}^{commit}"),
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({
        gitSpawnGate: gate,
        providerScenario: {
          pullRequest: {
            number: 91,
            title: "Switched PR worktree",
            url: "https://github.com/pingdotgg/codething-mvp/pull/91",
            baseRefName: "main",
            headRefName: "feature/pr-switched",
            state: "open",
          },
        },
      });

      const prepare = yield* Effect.forkChild(
        Effect.exit(
          preparePullRequestThread(manager, { cwd: repoDir, reference: "91", mode: "worktree" }),
        ),
      );
      yield* Deferred.await(gate.reached);
      yield* runGit(worktreePath, ["switch", "separate-work"]);
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(prepare);

      const upstreamOf = (branch: string) =>
        runGit(repoDir, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]).pipe(
          Effect.map((output) => output.stdout.trim()),
        );
      expect(yield* upstreamOf("separate-work")).toBe("origin/separate-work");
      expect(yield* upstreamOf("feature/pr-switched")).toBe("origin/feature/pr-switched");
    }),
  );

  it.effect("does not fail PR worktree prep when setup terminal startup fails", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const remoteDir = yield* createBareRemote();
      yield* runGit(repoDir, ["remote", "add", "origin", remoteDir]);
      yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/pr-setup-failure"]);
      NodeFS.writeFileSync(NodePath.join(repoDir, "setup-failure.txt"), "setup failure\n");
      yield* runGit(repoDir, ["add", "setup-failure.txt"]);
      yield* runGit(repoDir, ["commit", "-m", "PR setup failure branch"]);
      yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-setup-failure"]);
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/184/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);

      const { manager } = yield* makeManager({
        providerScenario: {
          pullRequest: {
            number: 184,
            title: "Setup failure PR",
            url: "https://github.com/pingdotgg/codething-mvp/pull/184",
            baseRefName: "main",
            headRefName: "feature/pr-setup-failure",
            state: "open",
          },
        },
        setupScriptRunner: {
          runForThread: (input) =>
            Effect.fail(
              new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
                threadId: input.threadId,
                worktreePath: input.worktreePath,
                operation: "openTerminal",
                cause: new Error("terminal start failed"),
              }),
            ),
        },
      });

      const result = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: "184",
        mode: "worktree",
        threadId: asThreadId("thread-pr-setup-failure"),
      });

      expect(result.branch).toBe("feature/pr-setup-failure");
      expect(result.worktreePath).not.toBeNull();
      expect(NodeFS.existsSync(result.worktreePath as string)).toBe(true);
    }),
  );

  it.effect.each([{ projectDir: "." }, { projectDir: "package" }])(
    "rejects worktree prep from $projectDir when the PR head branch is checked out in the main repo",
    ({ projectDir }) =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        const cwd = NodePath.join(repoDir, projectDir);
        NodeFS.mkdirSync(cwd, { recursive: true });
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
          cwd,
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

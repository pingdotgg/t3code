import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";

import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import {
  GitManagerError,
  GitCommandError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type GitManagerServiceError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type VcsPullResult,
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
} from "@t3tools/contracts/git";
import type { VcsError } from "@t3tools/contracts/vcs";

import * as GitManager from "./GitManager.ts";
import { parseRemoteNames } from "./remoteRefs.ts";
import { gitBool } from "../vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { withGitActionLease, withGitCheckoutLease } from "../workspace/workspaceLease.ts";

export interface GitWorkflowCheckoutOptions {
  /** Runs inside the checkout lease before changing HEAD. */
  readonly beforeCheckout?: Effect.Effect<void, GitCommandError>;
}

interface BlockingBranch {
  readonly name: string;
  /** `same`: it has the requested name. `nested`: one of the two names is a parent path of the other. */
  readonly relation: "same" | "nested";
}

export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  {
    readonly repositoryRoot: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly hasCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly hasRefNamed: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly currentBranch: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly upstreamDivergence: (cwd: string) => Effect.Effect<
      {
        readonly refName: string;
        readonly aheadCount: number;
        readonly behindCount: number;
        readonly details: GitVcsDriver.GitRemoteStatusDetails;
      } | null,
      GitManagerServiceError
    >;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly readStatusRefreshRefs: GitVcsDriver.GitVcsDriver["Service"]["readStatusRefreshRefs"];
    readonly readStatusPoll: GitVcsDriver.GitVcsDriver["Service"]["readStatusPoll"];
    readonly readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"];
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    /** The checkout's own HEAD file, inside a linked worktree's admin directory when there is one. */
    readonly headPath: (cwd: string) => Effect.Effect<string | null, never>;
    /** Where the branch's remote-tracking ref is, or will be after its first push. */
    readonly trackingRefPath: (cwd: string) => Effect.Effect<string | null, never>;
    readonly pullCurrentBranch: (cwd: string) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly autoPullDefaultBranch: (
      cwd: string,
      expectedBranch: string,
    ) => Effect.Effect<
      VcsPullResult | "checkout-changed" | "not-on-default-branch" | "working-tree-changes",
      GitCommandError
    >;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitManager.GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly prepareWorktreeCheckout: GitVcsDriver.GitVcsDriver["Service"]["prepareWorktreeCheckout"];
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
    /** The listed branch that keeps Git from creating `branch`, if any. */
    readonly findBlockingBranch: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly localBranchNames: ReadonlyArray<string>;
      /** Compare names exactly, even in a repository that ignores case. */
      readonly exactCase: boolean;
    }) => Effect.Effect<BlockingBranch | undefined>;
    readonly fetchRemote: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName?: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolvePublishedBranchRef: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly fallbackRemoteName: string;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string },
      GitCommandError
    >;
    readonly resolveWorktreeBaseRemote: GitVcsDriver.GitVcsDriver["Service"]["resolveWorktreeBaseRemote"];
    readonly fetchWorktreeBaseCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly remote?: GitVcsDriver.GitWorktreeBaseRemote;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string } | null,
      GitCommandError
    >;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"];
    readonly pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"];
    readonly removeKeepingHead: GitVcsDriver.GitVcsDriver["Service"]["removeKeepingHead"];
    readonly findSavedWorktreeHead: GitVcsDriver.GitVcsDriver["Service"]["findSavedWorktreeHead"];
    readonly holdsDeletedWorktreeHead: GitVcsDriver.GitVcsDriver["Service"]["holdsDeletedWorktreeHead"];
    readonly restoreDeletedWorktree: GitVcsDriver.GitVcsDriver["Service"]["restoreDeletedWorktree"];
    readonly forgetWorktreeHead: GitVcsDriver.GitVcsDriver["Service"]["forgetWorktreeHead"];
    readonly deleteLocalBranch: (
      input: GitVcsDriver.GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly renameBranch: (input: {
      readonly exactName?: boolean;
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) => Effect.Effect<{ readonly branch: string }, GitManagerServiceError>;
  }
>()("t3/git/GitWorkflowService") {}

function blockingBranch(
  branch: string,
  names: ReadonlyArray<string>,
  key: (name: string) => string,
): BlockingBranch | undefined {
  const wanted = key(branch);
  const same = names.find((name) => key(name) === wanted);
  if (same !== undefined) return { name: same, relation: "same" };
  const nested = names.find((name) => {
    const existing = key(name);
    return existing.startsWith(`${wanted}/`) || wanted.startsWith(`${existing}/`);
  });
  return nested === undefined ? undefined : { name: nested, relation: "nested" };
}

function nonRepositoryLocalStatus(): VcsStatusLocalResult {
  return {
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
  };
}

function nonRepositoryStatus(): VcsStatusResult {
  return {
    ...nonRepositoryLocalStatus(),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
}

function nonRepositoryListRefs(): VcsListRefsResult {
  return {
    refs: [],
    isRepo: false,
    hasPrimaryRemote: false,
    nextCursor: null,
    totalCount: 0,
  };
}

const detectionDetail = (cause: VcsError, fallback: string) =>
  cause._tag === "VcsRepositoryDetectionError" ? cause.detail : fallback;

type GitWorkflowManager = Pick<
  GitManager.GitManager["Service"],
  | "status"
  | "localStatus"
  | "remoteStatus"
  | "invalidateLocalStatus"
  | "invalidateRemoteStatus"
  | "invalidateStatus"
  | "resolvePullRequest"
  | "preparePullRequestThread"
  | "runStackedAction"
  | "createWorktree"
  | "prepareWorktreeCheckout"
  | "updateWorktreeSubmodules"
>;

const makeWithGitManager = Effect.fn("GitWorkflowService.makeWithGitManager")(function* (
  gitManager: GitWorkflowManager,
) {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;

  const skippedAutoPulls = new Set<string>();

  // Nested projects and path aliases must share the checkout's branch-mutation lease.
  const checkoutRoot = (rootPath: string) =>
    fileSystem.realPath(rootPath).pipe(Effect.orElseSucceed(() => rootPath));
  const withCheckoutLease = <A, E, R>(rootPath: string, effect: Effect.Effect<A, E, R>) =>
    checkoutRoot(rootPath).pipe(Effect.flatMap((cwd) => withGitCheckoutLease(cwd, effect)));

  const ensureGit = Effect.fn("GitWorkflowService.ensureGit")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git workflow.",
            ),
            cause,
          }),
      ),
    );
    return handle;
  });

  const ensureGitCommand = Effect.fn("GitWorkflowService.ensureGitCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git command.",
            ),
            cause,
          }),
      ),
    );
    return handle;
  });

  const withPullCheckoutLease = <A, E>(operation: string, cwd: string, pull: Effect.Effect<A, E>) =>
    ensureGitCommand(operation, cwd).pipe(
      Effect.flatMap(({ repository }) => withCheckoutLease(repository.rootPath, pull)),
    );

  const detectGitRepositoryForStatus = Effect.fn("GitWorkflowService.detectGitRepositoryForStatus")(
    function* (operation: string, cwd: string) {
      const handle = yield* registry.detect({ cwd }).pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation,
              cwd,
              detail: "Failed to detect a VCS repository for this Git workflow.",
              cause,
            }),
        ),
      );
      if (!handle) {
        return false;
      }
      return true;
    },
  );

  const detectGitRepositoryForCommand = Effect.fn(
    "GitWorkflowService.detectGitRepositoryForCommand",
  )(function* (operation: string, cwd: string) {
    const handle = yield* registry.detect({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: "Failed to detect a VCS repository for this Git command.",
            cause,
          }),
      ),
    );
    if (!handle) {
      return false;
    }
    return true;
  });

  const routeGitManager =
    <Input extends { readonly cwd: string }, Output>(
      operation: string,
      run: (input: Input) => Effect.Effect<Output, GitManagerServiceError>,
    ) =>
    (input: Input) =>
      ensureGit(operation, input.cwd).pipe(Effect.andThen(run(input)));

  return GitWorkflowService.of({
    repositoryRoot: Effect.fn("GitWorkflowService.repositoryRoot")(function (cwd) {
      return registry.detect({ cwd }).pipe(
        Effect.map((handle) => (handle?.kind === "git" ? handle.repository.rootPath : null)),
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "GitWorkflowService.repositoryRoot",
              cwd,
              detail: "Failed to detect a VCS repository for this Git workflow.",
              cause,
            }),
        ),
      );
    }),
    hasCommit: Effect.fn("GitWorkflowService.hasCommit")(function (input) {
      return ensureGitCommand("GitWorkflowService.hasCommit", input.cwd).pipe(
        Effect.andThen(
          git.execute({
            operation: "GitWorkflowService.hasCommit",
            cwd: input.cwd,
            args: ["rev-parse", "--verify", `${input.refName}^{commit}`],
            allowNonZeroExit: true,
          }),
        ),
        Effect.map((result) => result.exitCode === 0),
      );
    }),
    hasRefNamed: Effect.fn("GitWorkflowService.hasRefNamed")(function (input) {
      // Pattern characters would widen the ref match.
      return /[*?[\\]/.test(input.refName)
        ? Effect.succeed(false)
        : ensureGitCommand("GitWorkflowService.hasRefNamed", input.cwd).pipe(
            Effect.andThen(
              git.execute({
                operation: "GitWorkflowService.hasRefNamed",
                cwd: input.cwd,
                args: [
                  "for-each-ref",
                  // Lists every match: a longer name with this suffix can sort before the exact one.
                  "--format=%(refname)",
                  `refs/**/${input.refName}`,
                ],
              }),
            ),
            Effect.flatMap(({ stdout }) => {
              const refs = stdout.split(/\r?\n/).filter(Boolean);
              const named = refs.some((ref) => {
                const [, namespace, ...rest] = ref.split("/");
                if (namespace === "heads" || namespace === "tags")
                  return rest.join("/") === input.refName;
                // Custom namespaces have no known prefix to strip; Git decides on those.
                return namespace !== "remotes" || rest.slice(1).join("/") === input.refName;
              });
              if (named || !refs.some((ref) => ref.startsWith("refs/remotes/")))
                return Effect.succeed(named);
              // Only a remote whose own name contains a slash can still hold the branch.
              return git
                .execute({
                  operation: "GitWorkflowService.hasRefNamed",
                  cwd: input.cwd,
                  args: ["remote"],
                })
                .pipe(
                  Effect.map((result) =>
                    parseRemoteNames(result.stdout).some((remote) =>
                      refs.includes(`refs/remotes/${remote}/${input.refName}`),
                    ),
                  ),
                );
            }),
          );
    }),
    status: Effect.fn("GitWorkflowService.status")(function (input) {
      return detectGitRepositoryForStatus("GitWorkflowService.status", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? gitManager.status(input) : Effect.succeed(nonRepositoryStatus()),
        ),
      );
    }),
    localStatus: Effect.fn("GitWorkflowService.localStatus")(function (input, options) {
      return detectGitRepositoryForStatus("GitWorkflowService.localStatus", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository
            ? gitManager.localStatus(input, options)
            : Effect.succeed(nonRepositoryLocalStatus()),
        ),
      );
    }),
    currentBranch: Effect.fn("GitWorkflowService.currentBranch")(function* (cwd) {
      if (!(yield* detectGitRepositoryForStatus("GitWorkflowService.currentBranch", cwd))) {
        return null;
      }
      const result = yield* git.execute({
        operation: "GitWorkflowService.currentBranch",
        cwd,
        args: ["symbolic-ref", "--quiet", "HEAD"],
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      });
      if (result.exitCode === 0) {
        return trimAsciiWhitespace(result.stdout).replace(/^refs\/heads\//, "") || null;
      }
      if (result.exitCode === 1) return null;
      return yield* new GitCommandError({
        operation: "GitWorkflowService.currentBranch",
        command: "git symbolic-ref",
        cwd,
        argumentCount: 3,
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
        detail: "Failed to read the checked-out branch.",
      });
    }),
    upstreamDivergence: Effect.fn("GitWorkflowService.upstreamDivergence")(function* (cwd) {
      const details = yield* git.statusDetailsRemote(cwd, { refreshUpstream: false });
      return details.hasUpstream && details.branch !== null
        ? {
            refName: details.branch,
            aheadCount: details.aheadCount,
            behindCount: details.behindCount,
            details,
          }
        : null;
    }),
    remoteStatus: Effect.fn("GitWorkflowService.remoteStatus")(function (input, options) {
      return detectGitRepositoryForStatus("GitWorkflowService.remoteStatus", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? gitManager.remoteStatus(input, options) : Effect.succeed(null),
        ),
      );
    }),
    invalidateLocalStatus: gitManager.invalidateLocalStatus,
    invalidateRemoteStatus: gitManager.invalidateRemoteStatus,
    readStatusRefreshRefs: git.readStatusRefreshRefs,
    readStatusPoll: git.readStatusPoll,
    readRefSnapshot: git.readRefSnapshot,
    invalidateStatus: gitManager.invalidateStatus,
    headPath: Effect.fn("GitWorkflowService.headPath")(function* (cwd) {
      // Clients keep watching threads whose worktree was removed; spawning there fails noisily.
      if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))) return null;
      return yield* git
        .execute({
          operation: "GitWorkflowService.headPath",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
          Effect.orElseSucceed(() => null),
        );
    }),
    trackingRefPath: Effect.fn("GitWorkflowService.trackingRefPath")(function* (cwd) {
      return yield* git
        .execute({
          operation: "GitWorkflowService.trackingRefPath",
          cwd,
          args: [
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "refs/remotes",
            "--symbolic-full-name",
            "HEAD",
            "@{upstream}",
          ],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.flatMap(({ stdout }) => {
            // Without an upstream Git fails on the last argument, after printing the others.
            const match = /^([^]+)\nrefs\/heads\/(.+)\n(?:refs\/remotes\/(.+))?/.exec(stdout);
            // Git echoes that argument when the upstream is configured but its ref is missing.
            if (match && stdout.endsWith("\n@{upstream}\n")) {
              return git
                .execute({
                  operation: "GitWorkflowService.trackingRefPath",
                  cwd,
                  args: ["for-each-ref", "--format=%(upstream)", `refs/heads/${match[2]}`],
                })
                .pipe(
                  Effect.map((upstream) => {
                    const remoteRef = /^refs\/remotes\/(.+)/.exec(upstream.stdout)?.[1];
                    return `${match[1]}/${remoteRef ?? `origin/${match[2]}`}`;
                  }),
                );
            }
            return Effect.succeed(match && `${match[1]}/${match[3] ?? `origin/${match[2]}`}`);
          }),
          Effect.orElseSucceed(() => null),
        );
    }),
    pullCurrentBranch: Effect.fn("GitWorkflowService.pullCurrentBranch")(function (cwd) {
      return withPullCheckoutLease(
        "GitWorkflowService.pullCurrentBranch",
        cwd,
        git.pullCurrentBranch(cwd),
      );
    }),
    autoPullDefaultBranch: Effect.fn("GitWorkflowService.autoPullDefaultBranch")(
      function* (cwd, expectedBranch) {
        const { repository } = yield* ensureGitCommand(
          "GitWorkflowService.autoPullDefaultBranch",
          cwd,
        );
        const readCandidate = Effect.gen(function* () {
          const local = yield* git.statusDetailsLocal(cwd, {
            includeNumstat: false,
            fullStatCheck: true,
          });
          if (
            !local.isRepo ||
            local.branch !== expectedBranch ||
            !local.upstreamRef ||
            local.aheadCount > 0 ||
            local.behindCount <= 0
          )
            return "checkout-changed" as const;
          if (!local.isDefaultBranch) return "not-on-default-branch" as const;
          if (local.hasWorkingTreeChanges) return "working-tree-changes" as const;
          return local;
        });
        // The scan under the lease decides. Scan before it only to spare a checkout that stays dirty
        // or on another branch a fetch on every poll.
        if (skippedAutoPulls.has(cwd)) {
          const before = yield* readCandidate;
          if (typeof before === "string") return before;
        }

        // Status may have used stale refs. Fetch without holding up turn starts or writing FETCH_HEAD.
        const target = yield* git.prepareFastForward(cwd, expectedBranch);
        if (!target) return "checkout-changed" as const;

        return yield* withCheckoutLease(
          repository.rootPath,
          Effect.gen(function* () {
            const current = yield* readCandidate;
            if (typeof current === "string") {
              skippedAutoPulls.add(cwd);
              return current;
            }
            skippedAutoPulls.delete(cwd);
            if (
              (yield* git.resolveCommit({ cwd, revision: "@{upstream}" })).commitSha !==
              target.commitSha
            )
              return "checkout-changed" as const;
            yield* git.fastForward(cwd, target);
            return {
              status: "pulled" as const,
              refName: expectedBranch,
              upstreamRef: current.upstreamRef,
            };
          }),
        );
      },
      // Keep staged submodule repositories until the guarded checkout finishes or is skipped.
      Effect.scoped,
    ),
    runStackedAction: Effect.fn("GitWorkflowService.runStackedAction")(function (input, options) {
      return ensureGit("GitWorkflowService.runStackedAction", input.cwd).pipe(
        Effect.flatMap((handle) => checkoutRoot(handle.repository.rootPath)),
        Effect.flatMap((cwd) =>
          withGitActionLease(cwd, (withLocalChanges) =>
            gitManager.runStackedAction(input, { ...options, withLocalChanges }),
          ),
        ),
      );
    }),
    resolvePullRequest: routeGitManager(
      "GitWorkflowService.resolvePullRequest",
      gitManager.resolvePullRequest,
    ),
    preparePullRequestThread: Effect.fn("GitWorkflowService.preparePullRequestThread")(
      function (input, options) {
        return ensureGit("GitWorkflowService.preparePullRequestThread", input.cwd).pipe(
          Effect.flatMap((handle) =>
            input.mode === "local"
              ? withCheckoutLease(
                  handle.repository.rootPath,
                  (options?.beforeCheckout ?? Effect.void).pipe(
                    Effect.andThen(gitManager.preparePullRequestThread(input)),
                  ),
                )
              : gitManager.preparePullRequestThread(input),
          ),
        );
      },
    ),
    listRefs: Effect.fn("GitWorkflowService.listRefs")(function (input) {
      return detectGitRepositoryForCommand("GitWorkflowService.listRefs", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? git.listRefs(input) : Effect.succeed(nonRepositoryListRefs()),
        ),
      );
    }),
    createWorktree: Effect.fn("GitWorkflowService.createWorktree")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.createWorktree", input.cwd).pipe(
        Effect.andThen(gitManager.createWorktree(input, options)),
      );
    }),
    prepareWorktreeCheckout: gitManager.prepareWorktreeCheckout,
    updateWorktreeSubmodules: Effect.fn("GitWorkflowService.updateWorktreeSubmodules")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.updateWorktreeSubmodules", input.cwd).pipe(
          Effect.andThen(gitManager.updateWorktreeSubmodules(input)),
        );
      },
    ),
    listLocalBranchNames: Effect.fn("GitWorkflowService.listLocalBranchNames")(function (cwd) {
      return ensureGitCommand("GitWorkflowService.listLocalBranchNames", cwd).pipe(
        Effect.andThen(git.listLocalBranchNames(cwd)),
      );
    }),
    findBlockingBranch: Effect.fn("GitWorkflowService.findBlockingBranch")(function* (input) {
      const exact = blockingBranch(input.branch, input.localBranchNames, (name) => name);
      if (exact !== undefined || input.exactCase) return exact;
      const otherCase = blockingBranch(input.branch, input.localBranchNames, (name) =>
        name.toLowerCase(),
      );
      if (otherCase === undefined) return undefined;
      // Reftable keeps branches out of the file system, so names differing in case never collide.
      const [ignoreCase, refStorage] = yield* Effect.all(
        [
          git.readConfigValue(input.cwd, "core.ignoreCase"),
          git.readConfigValue(input.cwd, "extensions.refStorage"),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.orElseSucceed(() => [null, null] as const));
      return ignoreCase !== null && gitBool(ignoreCase) && refStorage?.toLowerCase() !== "reftable"
        ? otherCase
        : undefined;
    }),
    fetchRemote: Effect.fn("GitWorkflowService.fetchRemote")(function (input) {
      return ensureGitCommand("GitWorkflowService.fetchRemote", input.cwd).pipe(
        Effect.andThen(git.fetchRemote(input)),
      );
    }),
    remoteExists: Effect.fn("GitWorkflowService.remoteExists")(function (input) {
      return ensureGitCommand("GitWorkflowService.remoteExists", input.cwd).pipe(
        Effect.andThen(git.remoteExists(input)),
      );
    }),
    remoteBranchExists: Effect.fn("GitWorkflowService.remoteBranchExists")(function (input) {
      return ensureGitCommand("GitWorkflowService.remoteBranchExists", input.cwd).pipe(
        Effect.andThen(git.remoteBranchExists(input)),
      );
    }),
    resolvePrimaryRemoteName: Effect.fn("GitWorkflowService.resolvePrimaryRemoteName")(
      function (cwd) {
        return ensureGitCommand("GitWorkflowService.resolvePrimaryRemoteName", cwd).pipe(
          Effect.andThen(git.resolvePrimaryRemoteName(cwd)),
        );
      },
    ),
    resolvePublishedBranchRef: Effect.fn("GitWorkflowService.resolvePublishedBranchRef")(
      function (cwd, branch) {
        return ensureGitCommand("GitWorkflowService.resolvePublishedBranchRef", cwd).pipe(
          Effect.andThen(git.resolvePublishedBranchRef(cwd, branch)),
        );
      },
    ),
    resolveRemoteTrackingCommit: Effect.fn("GitWorkflowService.resolveRemoteTrackingCommit")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.resolveRemoteTrackingCommit", input.cwd).pipe(
          Effect.andThen(git.resolveRemoteTrackingCommit(input)),
        );
      },
    ),
    resolveWorktreeBaseRemote: Effect.fn("GitWorkflowService.resolveWorktreeBaseRemote")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.resolveWorktreeBaseRemote", input.cwd).pipe(
          Effect.andThen(git.resolveWorktreeBaseRemote(input)),
        );
      },
    ),
    fetchWorktreeBaseCommit: Effect.fn("GitWorkflowService.fetchWorktreeBaseCommit")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.fetchWorktreeBaseCommit", input.cwd).pipe(
          Effect.andThen(git.fetchWorktreeBaseCommit(input)),
        );
      },
    ),
    resolveDefaultBranchName: Effect.fn("GitWorkflowService.resolveDefaultBranchName")(
      function (cwd, remoteName) {
        return ensureGitCommand("GitWorkflowService.resolveDefaultBranchName", cwd).pipe(
          Effect.andThen(git.resolveDefaultBranchName(cwd, remoteName)),
        );
      },
    ),
    // A bare project has no work tree to resolve; the driver checks the worktree belongs to `cwd`.
    removeWorktree: git.removeWorktree,
    pruneWorktrees: Effect.fn("GitWorkflowService.pruneWorktrees")(function (input) {
      return ensureGitCommand("GitWorkflowService.pruneWorktrees", input.cwd).pipe(
        Effect.andThen(git.pruneWorktrees(input)),
      );
    }),
    removeKeepingHead: Effect.fn("GitWorkflowService.removeKeepingHead")(function (input, removal) {
      return ensureGitCommand("GitWorkflowService.removeKeepingHead", input.path).pipe(
        Effect.andThen(git.removeKeepingHead(input, removal)),
      );
    }),
    findSavedWorktreeHead: Effect.fn("GitWorkflowService.findSavedWorktreeHead")(function (input) {
      return ensureGitCommand("GitWorkflowService.findSavedWorktreeHead", input.cwd).pipe(
        Effect.andThen(git.findSavedWorktreeHead(input)),
      );
    }),
    holdsDeletedWorktreeHead: git.holdsDeletedWorktreeHead,
    restoreDeletedWorktree: git.restoreDeletedWorktree,
    forgetWorktreeHead: Effect.fn("GitWorkflowService.forgetWorktreeHead")(function (input) {
      return ensureGitCommand("GitWorkflowService.forgetWorktreeHead", input.cwd).pipe(
        Effect.andThen(git.forgetWorktreeHead(input)),
      );
    }),
    deleteLocalBranch: Effect.fn("GitWorkflowService.deleteLocalBranch")(function (input) {
      return ensureGitCommand("GitWorkflowService.deleteLocalBranch", input.cwd).pipe(
        Effect.andThen(git.deleteLocalBranch(input)),
      );
    }),
    createRef: Effect.fn("GitWorkflowService.createRef")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.createRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          input.switchRef
            ? withCheckoutLease(
                handle.repository.rootPath,
                (options?.beforeCheckout ?? Effect.void).pipe(Effect.andThen(git.createRef(input))),
              )
            : git.createRef(input),
        ),
      );
    }),
    switchRef: Effect.fn("GitWorkflowService.switchRef")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.switchRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          withCheckoutLease(
            handle.repository.rootPath,
            (options?.beforeCheckout ?? Effect.void).pipe(
              Effect.andThen(Effect.scoped(git.switchRef(input))),
            ),
          ),
        ),
      );
    }),
    renameBranch: Effect.fn("GitWorkflowService.renameBranch")(function (input) {
      return ensureGit("GitWorkflowService.renameBranch", input.cwd).pipe(
        Effect.andThen(git.renameBranch(input)),
      );
    }),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const gitManager = yield* GitManager.GitManager;
  return yield* makeWithGitManager(gitManager);
});

export const layer = Layer.effect(GitWorkflowService, make);

/**
 * Git-only workflow layer backed directly by `GitVcsDriver` without requiring `GitManager`
 * (pull-request / stacked-action operations fail if called).
 */
export const layerGitOnly = Layer.effect(
  GitWorkflowService,
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const unsupported = (op: string) => Effect.die(`GitWorkflowService.layerGitOnly: ${op}`);
    return yield* makeWithGitManager({
      status: () => unsupported("status"),
      localStatus: () => unsupported("localStatus"),
      remoteStatus: () => unsupported("remoteStatus"),
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      invalidateStatus: () => Effect.void,
      resolvePullRequest: () => unsupported("resolvePullRequest"),
      preparePullRequestThread: () => unsupported("preparePullRequestThread"),
      runStackedAction: () => unsupported("runStackedAction"),
      createWorktree: (input, options) => git.createWorktree(input, options),
      prepareWorktreeCheckout: git.prepareWorktreeCheckout,
      updateWorktreeSubmodules: (input) => git.updateWorktreeSubmodules(input.worktreePath),
    });
  }),
);

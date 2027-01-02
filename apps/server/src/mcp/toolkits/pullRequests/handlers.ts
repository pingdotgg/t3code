import {
  CommandId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError, GitManagerError } from "@t3tools/contracts/git";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalPushHooks } from "@t3tools/contracts/providerPolicy";
import {
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestDiffResult,
  type PullRequestRef,
  type PullRequestReviewCommentDraft,
  type PullRequestCheck,
  type PullRequestReviewThread,
  type PullRequestState,
  PullRequestListCursors,
} from "@t3tools/contracts/pullRequest";
import {
  type SourceControlFailureReason,
  SourceControlProviderError,
} from "@t3tools/contracts/sourceControl";
import type {
  PullRequestWatchUntil,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as FileSystem from "effect/FileSystem";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../../config.ts";
import * as GitManager from "../../../git/GitManager.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as AgentPullRequestEnds from "../../../orchestration-v2/AgentPullRequestEnds.ts";
import * as PullRequestSyncReactor from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import { PULL_REQUEST_ENDED_CLOSING } from "../../../orchestration-v2/pullRequestWatch.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import {
  PullRequestNumberRequiredError,
  linksTo,
  namesPullRequest,
  publicTarget,
  resolveBranchTarget,
  resolveTarget,
  type PullRequestTarget,
  type ResolvedTarget,
} from "../../../pullRequest/pullRequestTarget.ts";
import * as PullRequestReviewGuideService from "../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import { reviewPositionsInPatch } from "../../../pullRequest/pullRequestReviewPosition.ts";
import {
  ownPullRequestRepositories,
  pullRequestSyncKey,
} from "../../../pullRequest/pullRequestSyncKey.ts";
import { endedNote } from "../../../sourceControl/mergedListPage.ts";
import { sourceControlDefinitions } from "../../../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../../../sourceControl/threadPullRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { threadNotFound } from "../../threadAccess.ts";
import {
  type ListThreadPullRequestsResult,
  PullRequestArtifactSelector,
  PullRequestCursorInvalidError,
  PullRequestForgeError,
  type PullRequestLocalFailure,
  PullRequestNothingToDoError,
  type PullRequestReadSection,
  type ReadPullRequestResult,
  type ReviewLineComment,
  type ThreadPullRequestInput,
  PullRequestLinkFailedError,
  PullRequestUnlinkFailedError,
  PullRequestListFailedError,
  type PullRequestTargetInput,
  PullRequestThreadRequiredError,
  PullRequestGuideFailedError,
  PullRequestProjectNotFoundError,
  PullRequestsToolkit,
  type ThreadPullRequestEntry,
  alreadyEndedWatchNext,
  CHECKS_ALREADY_PASSED_WATCH_NEXT,
  snoozedUnwatchNext,
  CHILD_PULL_REQUEST_REPORT_NEXT,
  OPENED_PULL_REQUEST_NEXT,
  UNLINKED_PULL_REQUEST_NEXT,
} from "./tools.ts";
import { INLINE_PATCH_MAX_CHARS, patchFileName, patchFiles, savePatch } from "./patchFile.ts";
import { shortenStatusComment } from "./shortenStatusComment.ts";

const ReadCursor = Schema.Union([
  Schema.Struct({ diff: TrimmedNonEmptyString }),
  Schema.Struct({ checks: Schema.Literal("all") }),
  Schema.Struct({ fullComment: TrimmedNonEmptyString }),
  Schema.Struct({
    artifacts: PositiveInt,
    artifact: Schema.optional(PullRequestArtifactSelector),
    headSha: Schema.optional(TrimmedNonEmptyString),
  }),
  // Null marks a list the read did not ask for.
  Schema.Struct({
    threads: Schema.NullOr(NonNegativeInt),
    comments: Schema.NullOr(NonNegativeInt),
    includeResolved: Schema.Boolean,
  }),
]);
type ReadCursor = typeof ReadCursor.Type;

const ReadCursorJson = Schema.fromJsonString(ReadCursor);
const ListCursorsJson = Schema.fromJsonString(PullRequestListCursors);
const encodeReadCursorJson = Schema.encodeSync(ReadCursorJson);
const encodeListCursorsJson = Schema.encodeSync(ListCursorsJson);
const decodeReadCursorJson = Schema.decodeUnknownEffect(ReadCursorJson);
const decodeListCursorsJson = Schema.decodeUnknownEffect(ListCursorsJson);

const decodeCursorText = (cursor: string) =>
  Effect.fromResult(Base64Url.decodeString(cursor)).pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- tool failure is encoded to the agent; a malformed cursor's decode detail adds nothing
    Effect.mapError(() => new PullRequestCursorInvalidError({})),
  );

const readCursors = {
  encode: (value: ReadCursor) => Base64Url.encode(encodeReadCursorJson(value)),
  decode: (cursor: string) =>
    decodeCursorText(cursor).pipe(
      Effect.flatMap(decodeReadCursorJson),
      // oxlint-disable-next-line t3code/require-error-cause -- tool failure is encoded to the agent; a malformed cursor's decode detail adds nothing
      Effect.mapError(() => new PullRequestCursorInvalidError({})),
    ),
};

const listCursors = {
  encode: (value: PullRequestListCursors) => Base64Url.encode(encodeListCursorsJson(value)),
  decode: (cursor: string) =>
    decodeCursorText(cursor).pipe(
      Effect.flatMap(decodeListCursorsJson),
      // oxlint-disable-next-line t3code/require-error-cause -- tool failure is encoded to the agent; a malformed cursor's decode detail adds nothing
      Effect.mapError(() => new PullRequestCursorInvalidError({})),
    ),
};

/** Keeps one conversation page near the size of a capped CI log. */
const CONVERSATION_PAGE_CHARS = 32_000;
const THREAD_COMMENT_PAGES = 4;
/** Diff pages searched for review comment lines; a PR past this is too big to review by line. */
const REVIEW_DIFF_PAGES = 10;

function readComment(comment: PullRequestActivity["comments"][number], full: boolean) {
  // Only a bot's comment on the PR itself is a status report. Its reviews and threads hold findings.
  const body =
    full || comment.kind !== "issue-comment" || comment.author?.isBot !== true
      ? comment.body
      : shortenStatusComment(comment.body);
  return {
    id: comment.id,
    kind: comment.kind,
    author: comment.author?.login ?? null,
    body,
    ...(body === comment.body
      ? {}
      : { fullTextCursor: readCursors.encode({ fullComment: comment.id }) }),
    createdAt: comment.createdAt,
    ...(comment.editedAt ? { editedAt: comment.editedAt } : {}),
    path: comment.path,
    reviewState: comment.reviewState,
    ...(comment.approvalConfirmed === undefined
      ? {}
      : { approvalConfirmed: comment.approvalConfirmed }),
  };
}

function conversationPage(
  activity: PullRequestActivity,
  start: { readonly threads: number | null; readonly comments: number | null },
  includeResolved: boolean,
) {
  // Offsets index the unfiltered lists, whose order resolving a thread does not change.
  const { reviewThreads, comments } = activity;
  const pageThreads: Array<PullRequestReviewThread> = [];
  const pageComments: Array<ReturnType<typeof readComment>> = [];
  let size = 0;
  let thread = start.threads === null ? null : Math.min(start.threads, reviewThreads.length);
  let comment = start.comments === null ? null : Math.min(start.comments, comments.length);
  const fits = (item: unknown) => {
    const next = size + JSON.stringify(item).length;
    if (next > CONVERSATION_PAGE_CHARS && pageThreads.length + pageComments.length > 0) {
      return false;
    }
    size = next;
    return true;
  };
  // Review threads come first: they hold the feedback an agent acts on.
  while (thread !== null && thread < reviewThreads.length) {
    const next = reviewThreads[thread]!;
    if (includeResolved || !next.isResolved) {
      if (!fits(next)) break;
      pageThreads.push(next);
    }
    thread += 1;
  }
  const threadsDone = thread === null || thread === reviewThreads.length;
  if (threadsDone) {
    while (comment !== null && comment < comments.length) {
      const next = readComment(comments[comment]!, false);
      if (!fits(next)) break;
      pageComments.push(next);
      comment += 1;
    }
  }
  const done = threadsDone && (comment === null || comment === comments.length);
  return {
    threads: pageThreads,
    comments: pageComments,
    next: done ? null : { threads: thread, comments: comment, includeResolved },
  };
}

/** The check runs an agent may have to act on or wait for; `checks` counts the others. */
const isOpenCheck = (check: PullRequestCheck) =>
  check.placeholder === true ||
  (check.status !== "success" && check.status !== "skipped" && check.status !== "neutral");

function checksSummary(checks: ReadonlyArray<PullRequestCheck>) {
  let passed = 0;
  let skipped = 0;
  let neutral = 0;
  let pending = 0;
  let incomplete = false;
  const failed: Array<string> = [];
  for (const check of checks) {
    if (check.placeholder === true) incomplete = true;
    else if (check.status === "failure" || check.status === "cancelled") failed.push(check.name);
    else if (check.status === "pending" || check.status === "action-required") pending += 1;
    else if (check.status === "skipped") skipped += 1;
    else if (check.status === "neutral") neutral += 1;
    else if (check.status === "success") passed += 1;
  }
  return {
    passed,
    pending,
    failed,
    ...(skipped > 0 ? { skipped } : {}),
    ...(neutral > 0 ? { neutral } : {}),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

function entryOf(
  link: ThreadPullRequestLink,
  chains: ReturnType<typeof resolveThreadPullRequestChains>,
): ThreadPullRequestEntry {
  const key = threadPullRequestKeyOf(link);
  let stack: ThreadPullRequestEntry["stack"] = null;
  for (const chain of chains) {
    if (chain.layers.length < 2) continue;
    const index = chain.layers.findIndex((layer) => threadPullRequestKeyOf(layer) === key);
    if (index !== -1) {
      stack = { kind: chain.kind, position: chain.depths[index]! + 1, size: chain.layers.length };
      break;
    }
  }
  return {
    host: normalizeThreadPullRequestKey(link).host,
    repository: link.repository,
    number: link.number,
    url: link.url,
    source: link.source,
    watching: link.watch !== undefined,
    state: link.snapshot?.state ?? null,
    title: link.snapshot?.title ?? null,
    headBranch: link.snapshot?.headBranch ?? null,
    baseBranch: link.snapshot?.baseBranch ?? null,
    isDraft: link.snapshot?.isDraft ?? null,
    stack,
  };
}

const PULL_REQUEST_LIST_PAGE_SIZE = 50;

// A total order that survives unlinking: the cursor names a position, not an index, so removing
// PRs already returned cannot skip later ones. PRs linked in one call share `linkedAt`.
function pullRequestListPosition(link: ThreadPullRequestLink): string {
  return [link.linkedAt, link.host, link.repository, String(link.number).padStart(10, "0")].join(
    " ",
  );
}

function listThreadPullRequests(
  thread: Pick<OrchestrationV2ThreadShell, "pullRequests">,
  cursor?: string,
  states?: ReadonlyArray<PullRequestState>,
): ListThreadPullRequestsResult {
  const chains = resolveThreadPullRequestChains(thread.pullRequests ?? []);
  const after = visibleThreadPullRequests(thread.pullRequests ?? [])
    // An empty list is no filter: clients that fill every optional field send `[]`.
    .filter(
      (link) =>
        states === undefined ||
        states.length === 0 ||
        states.includes(link.snapshot?.state ?? "open"),
    )
    .map((link) => ({ link, position: pullRequestListPosition(link) }))
    .filter(({ position }) => cursor === undefined || position > cursor)
    .toSorted((left, right) => (left.position < right.position ? -1 : 1));
  const page = after.slice(0, PULL_REQUEST_LIST_PAGE_SIZE);
  const pageKeys = new Set(page.map(({ link }) => threadPullRequestKeyOf(link)));
  return {
    pullRequests: page.map(({ link }) => entryOf(link, chains)),
    // Stacks with a pull request on this page, whole.
    chains: chains
      .filter((chain) => chain.layers.some((layer) => pageKeys.has(threadPullRequestKeyOf(layer))))
      .map((chain) => ({
        kind: chain.kind,
        numbers: chain.layers.map((layer) => layer.number),
      })),
    nextCursor: after.length > page.length ? page.at(-1)!.position : null,
  };
}

function projectForPullRequest(
  projects: ReadonlyArray<OrchestrationProjectShell>,
  target: { readonly host: string; readonly repository: string },
  preferred: OrchestrationProjectShell | undefined,
): OrchestrationProjectShell | undefined {
  // Match the guide service's host-level repository key, including Azure DevOps org/project/_git/repo.
  const matches = (project: OrchestrationProjectShell) => {
    const own = pullRequestSyncKey(
      { projectId: project.id, host: target.host, repository: target.repository, number: 1 },
      project.repositoryIdentity ?? undefined,
    );
    return (
      own !== null &&
      ownPullRequestRepositories(project.repositoryIdentity).some(
        ({ key }) => own.host === key.host && own.repository === key.repository,
      )
    );
  };
  if (preferred !== undefined && matches(preferred)) return preferred;
  return projects.find(matches);
}

const isPushHooksUnapproved = Schema.is(GitManager.GitPushHooksUnapprovedError);
const isPullRequestProviderError = Schema.is(PullRequestProviderError);
const isSourceControlProviderError = Schema.is(SourceControlProviderError);

/**
 * The closed reason the forge layer gave for a failure, for analytics to tell causes apart. The
 * services wrap the provider's error as `cause`, at most a few levels down.
 */
const forgeFailureReason = (
  error: unknown,
  depth = 0,
): { readonly reason?: SourceControlFailureReason } => {
  if (isPullRequestProviderError(error)) {
    return error.reason === "failed" ? {} : { reason: error.reason };
  }
  if (isSourceControlProviderError(error) && error.reason !== undefined) {
    return { reason: error.reason };
  }
  return depth < 3 && typeof error === "object" && error !== null && "cause" in error
    ? forgeFailureReason(error.cause, depth + 1)
    : {};
};
const isPullRequestNotOpened = Schema.is(GitManager.GitPullRequestNotOpenedError);
const isForgeError = Schema.is(PullRequestForgeError);
const isGitManagerError = Schema.is(GitManagerError);
const isGitCommandError = Schema.is(GitCommandError);

/**
 * Why a call failed on this machine rather than at the host, for analytics. Git's own reason
 * comes first: why it refused a push says more than that the push failed.
 */
const localFailureReason = (error: unknown): PullRequestLocalFailure | undefined => {
  const chain: Array<object> = [];
  for (let at = error; chain.length <= 3 && typeof at === "object" && at !== null;) {
    chain.push(at);
    at = "cause" in at ? at.cause : undefined;
  }
  const git = chain.find(isGitCommandError);
  const reason = git?.reason ?? chain.find(isGitManagerError)?.reason;
  if (reason !== undefined) return reason;
  if (chain.some(isPushHooksUnapproved)) return "push-hooks-unapproved";
  // No provider has this kind: the remote is no forge T3 Code knows, so no host was asked.
  if (chain.some((cause) => isSourceControlProviderError(cause) && cause.provider === "unknown")) {
    return "unknown-host";
  }
  return git === undefined ? undefined : "git-failed";
};

/** The thread and project lookups fail with a forge error of their own, told apart here. */
const projectUnreadable = <E>(error: E) =>
  isForgeError(error)
    ? new PullRequestForgeError({ local: "project-unreadable", cause: error.cause })
    : error;

/** A failed pull_request_create, with the forge's reason or else why it failed on this machine. */
const createFailure = (error: { readonly message: string }, detail = error.message) => {
  const forge = forgeFailureReason(error);
  const local = forge.reason === undefined ? localFailureReason(error) : undefined;
  return new PullRequestForgeError({
    detail,
    ...forge,
    ...(local === undefined ? {} : { local }),
    cause: error,
  });
};

const PUSH_HOOKS_DECLINED =
  "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.";
const PUSH_HOOKS_UNCONFIRMED =
  "T3 Code has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.";
const PUSH_HOOKS_KEPT_CHANGING =
  "This repository's push hooks kept changing while approval was asked. Nothing was pushed.";
const LABELS_NOT_ADDED =
  "Its labels could not be added. Add them with pull_request_update, which says why if it fails.";
const PUSH_HOOKS_SKIPPED =
  "The repository's push hooks were not run, because this client cannot ask a person to approve them.";

const pushHooksRefused = (answer: "declined" | "unconfirmed") =>
  answer === "declined"
    ? new PullRequestForgeError({ local: "push-hooks-declined", detail: PUSH_HOOKS_DECLINED })
    : new PullRequestForgeError({
        local: "push-hooks-unconfirmed",
        detail: PUSH_HOOKS_UNCONFIRMED,
      });

// Each request is followed by one push, so the last approval is tried too.
const PUSH_HOOKS_MAX_REQUESTS = 3;

/**
 * A request's state: the digest it asks about and which request of its call this is. A client
 * asked by a call's answer sends it back with the reply, so the count goes on where it stopped.
 * A client that sends back another count changes only how often its person is asked.
 */
const pushHooksRequestState = (hooks: GitManager.GitPushHooksUnapprovedError, request: number) =>
  `${pushHooksApprovalKey(hooks).join(" ")} ${request}`;
const pushHooksRequestOf = (state: string) => {
  const match = /^(.+) ([1-9]\d*)$/.exec(state);
  return match === null ? undefined : { digest: match[1]!, request: Number(match[2]) };
};

/**
 * What one approval is given for, and so what a client that remembers approvals remembers it by:
 * the contents of the named files. The request's state carries these whole and its text the
 * start of each, so edited files read differently and are asked about again.
 */
const pushHooksApprovalKey = (hooks: GitManager.GitPushHooksUnapprovedError) => [hooks.digest];

/** The branch and hooks one approval names, for a client that shows them as details. */
const pushHooksNamed = (
  cwd: string,
  hooks: GitManager.GitPushHooksUnapprovedError,
): ProviderApprovalPushHooks => ({
  branch: hooks.branch,
  // Hooks kept in the checkout read as the person knows them, such as `.husky/pre-push`.
  files: hooks.files.map((file) =>
    file.startsWith(cwd) && /^[\\/]/.test(file.slice(cwd.length))
      ? file.slice(cwd.length + 1)
      : file,
  ),
  commands: hooks.commands,
});

/** What the person approves: the push, the hooks named, and the start of the approval's key. */
const pushHooksQuestion = (
  { branch, files, commands: configured }: ProviderApprovalPushHooks,
  hooks: GitManager.GitPushHooksUnapprovedError,
) => {
  const list = (one: string, many: string, items: ReadonlyArray<string>) =>
    items.length === 0
      ? []
      : items.length === 1
        ? [`${one} ${items[0]}`]
        : [`${many} ${items.slice(0, -1).join(", ")} and ${items.at(-1)}`];
  // A command is quoted whole on one line, so it cannot read as part of the question.
  const commands = configured.map(({ name, command }) => `${name} (${JSON.stringify(command)})`);
  const named = [
    ...list("hook file", "hook files", files),
    ...list("configured hook", "configured hooks", commands),
  ].join(" and its ");
  const key = pushHooksApprovalKey(hooks)
    .map((part) => part.slice(0, 8))
    .join(" ");
  return `Push ${branch} and run this repository's ${named} (contents ${key})?`;
};

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
  const watches = yield* PullRequestWatchService.PullRequestWatchService;
  const agentEnds = yield* AgentPullRequestEnds.AgentPullRequestEnds;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const pullRequestSync = yield* PullRequestSyncReactor.PullRequestSyncReactor;
  const git = yield* GitManager.GitManager;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;

  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = (yield* ServerSettings.ServerSettingsService).managedPolicy?.limits
    ?.maxRuntimeMode;

  const commandId = (tag: string, threadId: ThreadId) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((uuid) => CommandId.make(`server:${tag}:${threadId}:${uuid}`)),
    );

  const requireThread = Effect.fn("PullRequestsToolkit.requireThread")(function* (
    Failure:
      | typeof PullRequestLinkFailedError
      | typeof PullRequestUnlinkFailedError
      | typeof PullRequestListFailedError
      | typeof PullRequestForgeError,
    requested: ThreadId | undefined,
    acceptsThreadId = true,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("pull-requests");
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) {
      return yield* new PullRequestThreadRequiredError({
        acceptsThreadId,
        linked: scope.client?.linked,
      });
    }
    const thread = yield* engine.getThreadShell(threadId).pipe(
      Effect.map(Option.fromNullishOr),
      Effect.mapError((cause) => new Failure({ cause })),
    );
    if (Option.isNone(thread) || thread.value.deletedAt !== null) {
      return yield* threadNotFound(engine, scope, threadId, `Thread ${threadId} was not found.`);
    }
    return thread.value;
  });

  const projectOf = (
    thread: OrchestrationV2ThreadShell,
    Failure:
      | typeof PullRequestLinkFailedError
      | typeof PullRequestUnlinkFailedError
      | typeof PullRequestForgeError,
  ) =>
    pullRequests
      .addressedProject(thread.projectId)
      .pipe(Effect.mapError((cause) => new Failure({ cause })));

  const targetOf = (
    thread: OrchestrationV2ThreadShell,
    input: PullRequestTarget,
    project: OrchestrationProjectShell | undefined,
  ) =>
    resolveTarget(input, project).pipe(
      Effect.flatMap((named) =>
        pullRequests
          .publicHost(thread.projectId, named)
          .pipe(Effect.map((host) => publicTarget(named, host))),
      ),
    );

  const threadLinksTo = (thread: OrchestrationV2ThreadShell, target: ResolvedTarget) =>
    linksTo(threadPullRequestsOf(thread), target, (link) =>
      pullRequests.publicHost(thread.projectId, link),
    );

  // A multi-repository project's folder is usually not a repository itself, so the PR opens from
  // the one repository the thread works in there.
  const pullRequestCwd = Effect.fn("PullRequestsToolkit.pullRequestCwd")(function* (
    thread: OrchestrationV2ThreadShell,
    project: OrchestrationProjectShell,
  ) {
    const own = thread.worktreePath ?? project.workspaceRoot;
    if (project.repositoryIdentity != null) return own;
    // A repository with no remote also has no identity; its PR must not go to a nested one.
    const ownIsRepository = yield* fileSystem
      .exists(path.join(own, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (ownIsRepository) return own;
    const { folders } = yield* workspaceFolders
      .forThread({ projectId: thread.projectId, worktreePath: thread.worktreePath })
      .pipe(
        Effect.mapError(
          (error) =>
            new PullRequestForgeError({
              local: "project-unreadable",
              detail: error.message,
              cause: error,
            }),
        ),
      );
    const repositories = folders.filter((folder) => folder.isGitRepository);
    if (repositories.length <= 1) return repositories[0]?.path ?? own;
    return yield* new PullRequestForgeError({
      local: "several-repositories",
      detail: `This project's folder is not a repository and holds several (${repositories
        .map((folder) => folder.name)
        .join(", ")}), so pull_request_create cannot tell which one to open a PR from.`,
    });
  });

  const dispatchFailure =
    (Failure: typeof PullRequestLinkFailedError | typeof PullRequestUnlinkFailedError) =>
    <E>(
      cause: Cause.Cause<E>,
    ): Effect.Effect<never, PullRequestLinkFailedError | PullRequestUnlinkFailedError> =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.fail(new Failure({ cause }));

  // The domain service owns the registration span.
  const setWatching = Effect.fnUntraced(function* (
    input: PullRequestTargetInput & { readonly until?: PullRequestWatchUntil | undefined },
    watching: boolean,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("pull-requests");
    const threadId = input.threadId ?? scope.thread?.threadId;
    if (threadId === undefined) {
      return yield* new PullRequestThreadRequiredError({
        acceptsThreadId: true,
        linked: scope.client?.linked,
      });
    }
    return yield* watches
      .setWatching({ threadId, target: input, watching, until: input.until })
      .pipe(
        Effect.map((result) =>
          result.state !== undefined
            ? { ...result, next: alreadyEndedWatchNext(result.state) }
            : result.checksState === "passing"
              ? { ...result, next: CHECKS_ALREADY_PASSED_WATCH_NEXT }
              : result.snoozedUntil !== undefined
                ? { ...result, next: snoozedUnwatchNext(result.snoozedUntil) }
                : result,
        ),
        Effect.catchTags({
          PullRequestWatchThreadNotFoundError: (error) =>
            threadNotFound(engine, scope, error.threadId, error.message),
        }),
      );
  });

  const locateAll = Effect.fn("PullRequestsToolkit.locateAll")(function* (
    targets: ReadonlyArray<Omit<PullRequestTargetInput, "threadId">>,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("pull-requests");
    const callerThread =
      scope.thread === undefined
        ? undefined
        : yield* engine.getThreadShell(scope.thread.threadId).pipe(
            Effect.orElseSucceed(() => null),
            Effect.map((shell) => shell ?? undefined),
          );
    const known = yield* projects
      .listShells()
      .pipe(Effect.mapError((cause) => new PullRequestListFailedError({ cause })));
    const callerProject =
      callerThread === undefined
        ? undefined
        : yield* pullRequests
            .addressedProject(callerThread.projectId)
            .pipe(Effect.mapError((cause) => new PullRequestListFailedError({ cause })));
    // A pull request named by host and repository builds its URL through the project that holds
    // it, which need not be the caller's.
    const urlProject = (input: PullRequestTargetInput) =>
      input.url === undefined && input.host !== undefined && input.repository !== undefined
        ? (projectForPullRequest(
            known,
            { host: input.host, repository: input.repository },
            callerProject,
          ) ?? callerProject)
        : callerProject;
    // A checkout behind a GitHub proxy names the proxy, while its pull requests are on github.com.
    const proxiedProject = (target: ResolvedTarget) =>
      Effect.findFirst(
        callerProject === undefined ? known : [callerProject, ...known],
        (project) => {
          const own = ownPullRequestRepositories(project.repositoryIdentity).find(
            ({ key }) => key.repository === target.repository,
          );
          return own === undefined
            ? Effect.succeed(false)
            : pullRequests
                .publicHost(project.id, own.key)
                .pipe(Effect.map((host) => host === target.host));
        },
      ).pipe(Effect.map(Option.getOrUndefined));
    return yield* Effect.forEach(targets, (input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input, urlProject(input));
        const project =
          projectForPullRequest(known, target, callerProject) ?? (yield* proxiedProject(target));
        return { target, project };
      }).pipe(
        Effect.map(({ target, project }) => ({
          input,
          target,
          project,
          callerProject,
          failure: null,
        })),
        Effect.catch((error) =>
          Effect.succeed({
            input,
            target: null,
            project: undefined,
            callerProject,
            failure: error.message,
          }),
        ),
      ),
    );
  });

  const guideReference = (
    project: OrchestrationProjectShell,
    target: { readonly host: string; readonly repository: string; readonly number: number },
  ) => ({
    projectId: project.id,
    host: target.host,
    repository: target.repository,
    number: target.number,
  });

  const guideFailureDetail = (error: { readonly message: string }) =>
    "detail" in error && typeof error.detail === "string" ? error.detail : error.message;

  const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
    handle: (params: P) => Effect.Effect<A, E, R>,
  ) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

  const forgeFailure = (error: { readonly message: string }) =>
    new PullRequestForgeError({
      detail: error.message,
      ...forgeFailureReason(error),
      cause: error,
    });

  // Layers below the target are pinned to the heads read here; the host refuses if any moved.
  const stackMergeScope = Effect.fnUntraced(function* (
    ref: PullRequestRef,
    input: { readonly expectedHeadSha: string },
  ) {
    const read = pullRequests
      .stack(ref, { bypassCache: true, includeDetails: false })
      .pipe(Effect.mapError(forgeFailure));
    let stack = yield* read;
    if (stack === null) {
      const linked = yield* pullRequests.linkStack(ref).pipe(Effect.mapError(forgeFailure));
      if (linked !== null) stack = yield* read;
    }
    const end = stack?.layers.findIndex((layer) => layer.number === ref.number) ?? -1;
    if (stack === null || end === -1)
      return yield* new PullRequestForgeError({
        detail: `PR #${ref.number} has no open PR below it to stack with, or this host has no native stacks. Merge it without stack.`,
      });
    const expectedStackHeads: Array<{ readonly number: number; readonly headSha: string }> = [];
    for (const layer of stack.layers.slice(0, end + 1)) {
      if (layer.state === "merged") continue;
      const headSha =
        layer.number !== ref.number
          ? layer.headSha
          : layer.headSha !== undefined &&
              PullRequestService.isHeadSha(layer.headSha, input.expectedHeadSha)
            ? layer.headSha
            : input.expectedHeadSha;
      if (headSha === undefined)
        return yield* new PullRequestForgeError({
          detail: `The host did not report PR #${layer.number}'s head, so the stack cannot be pinned. Try again.`,
        });
      expectedStackHeads.push({ number: layer.number, headSha });
    }
    return { stackNumber: stack.number, expectedStackHeads };
  });

  /** A login or org/team, matched to the host's own reviewer id. */
  const reviewerNamed = (ref: PullRequestRef, name: string) =>
    pullRequests.reviewerCandidates({ ...ref, query: name }).pipe(
      Effect.mapError(forgeFailure),
      Effect.flatMap(({ candidates }) => {
        const wanted = name.toLowerCase();
        const match = candidates.find(
          (candidate) =>
            candidate.login.toLowerCase() === wanted || candidate.id.toLowerCase() === wanted,
        );
        return match === undefined
          ? Effect.fail(
              new PullRequestForgeError({
                detail: `No reviewer named ${name} can be requested on this PR.`,
              }),
            )
          : Effect.succeed({ id: match.id, kind: match.kind });
      }),
    );

  /** Line comments placed by the PR's diff, which says whether each line was added, removed, or kept. */
  const reviewComments = Effect.fn("PullRequestsToolkit.reviewComments")(function* (
    ref: PullRequestRef,
    comments: ReadonlyArray<ReviewLineComment>,
  ) {
    const placed = new Map<ReviewLineComment, PullRequestReviewCommentDraft>();
    // Comments whose end line some page showed, so a failure names the line that is missing.
    const lineShown = new Set<ReviewLineComment>();
    const unplaced = () => comments.filter((comment) => !placed.has(comment));
    let cursor: string | undefined;
    for (let page = 0; page < REVIEW_DIFF_PAGES && unplaced().length > 0; page += 1) {
      const diff = yield* pullRequests
        .diff({ ...ref, ...(cursor === undefined ? {} : { cursor }) })
        .pipe(Effect.mapError(forgeFailure));
      const pending = unplaced();
      const locate = reviewPositionsInPatch(diff.patch, pending);
      for (const comment of pending) {
        const side = comment.side ?? "new";
        const end = locate(comment.path, comment.line, side);
        const start =
          comment.startLine === undefined
            ? undefined
            : locate(comment.path, comment.startLine, side);
        if (end !== null) lineShown.add(comment);
        if (end === null || start === null) continue;
        placed.set(comment, {
          path: comment.path,
          ...(end.oldPath === undefined ? {} : { oldPath: end.oldPath }),
          position: end.position,
          ...(start === undefined ? {} : { startPosition: start.position }),
          body: comment.body,
        });
      }
      if (diff.nextCursor === null) break;
      cursor = diff.nextCursor;
    }
    const missing = unplaced()[0];
    if (missing !== undefined) {
      const missingLine =
        missing.startLine !== undefined && lineShown.has(missing)
          ? missing.startLine
          : missing.line;
      return yield* new PullRequestForgeError({
        detail: `${missing.path} line ${missingLine} (${missing.side ?? "new"} side) is not in this PR's diff. Comment on a changed line or one shown around it.`,
      });
    }
    return comments.map((comment) => placed.get(comment)!);
  });

  const branchTarget = (
    thread: OrchestrationV2ThreadShell,
    project: OrchestrationProjectShell | undefined,
  ) =>
    resolveBranchTarget(thread, project, (ref) =>
      pullRequests.summary(ref).pipe(Effect.mapError(forgeFailure)),
    );

  /** The thread's checkout, its project, and the PR the input names (default: the branch's). */
  const locate = Effect.fn("PullRequestsToolkit.locate")(function* (input: ThreadPullRequestInput) {
    if (input.repository !== undefined && input.number === undefined) {
      return yield* new PullRequestNumberRequiredError();
    }
    const thread = yield* requireThread(PullRequestForgeError, undefined, false);
    const project = yield* projectOf(thread, PullRequestForgeError);
    if (project === undefined) {
      return yield* new PullRequestProjectNotFoundError({ repository: input.repository ?? "" });
    }
    const branchRepository =
      project.repositoryIdentity == null
        ? undefined
        : (sourceControlDefinitions.repositorySelector(project.repositoryIdentity) ?? undefined);
    const targetRepository = input.repository ?? branchRepository;
    const projectHost =
      project.repositoryIdentity == null
        ? null
        : sourceControlDefinitions
            .changeRequestHost(project.repositoryIdentity, project.repositoryIdentity.provider)
            ?.toLowerCase();
    // A number names a PR on the project's own host when it has one; links only fill a missing host.
    const matchedLinks = visibleThreadPullRequests(threadPullRequestsOf(thread)).filter(
      (link) =>
        link.number === input.number &&
        (projectHost == null || link.host.toLowerCase() === projectHost) &&
        (targetRepository === undefined ||
          link.repository.toLowerCase() === targetRepository.toLowerCase()),
    );
    // A known PR's own URL names its host, which a project without a recognised remote cannot.
    const known = matchedLinks.length === 1 ? matchedLinks[0] : undefined;
    const named =
      known !== undefined
        ? { url: known.url, repository: known.repository, number: known.number }
        : { number: input.number, repository: targetRepository };
    const target = yield* targetOf(
      thread,
      input.number === undefined ? yield* branchTarget(thread, project) : named,
      project,
    );
    const ref: PullRequestRef = {
      projectId: project.id,
      host: target.host,
      repository: target.repository,
      number: target.number,
    };
    return { thread, project, target, ref };
  });

  const identityOf = (target: ResolvedTarget) => ({
    host: target.host,
    repository: target.repository,
    number: target.number,
    url: target.url,
  });

  /** The thread's comments past its first page, when the host pages them. */
  const restOfThread = Effect.fn("PullRequestsToolkit.restOfThread")(function* (
    ref: PullRequestRef,
    thread: PullRequestReviewThread,
  ) {
    const comments: Array<PullRequestReviewThread["comments"][number]> = [];
    let cursor = thread.nextCommentsCursor;
    for (let page = 0; cursor !== undefined && page < THREAD_COMMENT_PAGES; page += 1) {
      const read = yield* pullRequests
        .threadComments({ ...ref, threadId: thread.id, cursor }, "conversation")
        .pipe(Effect.option);
      if (Option.isNone(read)) break;
      comments.push(...read.value.comments);
      cursor = read.value.nextCursor ?? undefined;
    }
    return { comments, moreComments: cursor !== undefined };
  });

  const readArtifacts = Effect.fn("PullRequestsToolkit.readArtifacts")(function* (
    ref: PullRequestRef,
    detail: PullRequestDetail,
    page: number,
    artifact: typeof PullRequestArtifactSelector.Type | undefined,
  ) {
    if (
      !detail.capabilities.artifacts ||
      !sourceControlDefinitions.get(detail.provider).changeRequestArtifactsUrl?.(detail.url)
    )
      return;
    const reports = yield* pullRequests
      .artifacts({ ...ref, headSha: detail.headSha, page })
      .pipe(
        Effect.catch((error) =>
          error.reason === "not-found" ||
          error.reason === "provider-unsupported" ||
          forgeFailureReason(error).reason === "forbidden"
            ? Effect.undefined
            : Effect.fail(forgeFailure(error)),
        ),
      );
    if (!reports) return;
    let rows = reports.items;
    if (artifact !== undefined) {
      const match = rows.find((item) => item.number === artifact || item.name === artifact);
      rows = match ? [match] : [];
    }
    const items = rows.map(({ number, name, type, commitSha, updatedAt, body, truncated }) => ({
      number,
      name,
      type,
      commitSha,
      updatedAt,
      ...(artifact === undefined
        ? {}
        : { body, ...(truncated ? { truncated: true as const } : {}) }),
    }));
    return {
      items,
      nextCursor:
        reports.hasNextPage && (artifact === undefined || items.length === 0)
          ? readCursors.encode({ artifacts: page + 1, artifact, headSha: detail.headSha })
          : null,
    };
  });

  // Only a thread on this machine gets here (see `locate`), so its agent can open the file.
  const readDiff = Effect.fn("PullRequestsToolkit.readDiff")(function* (
    ref: PullRequestRef,
    headSha: string | null,
    cursor: string | undefined,
    diff: PullRequestDiffResult,
  ) {
    const page = {
      truncated: diff.truncated,
      nextCursor: diff.nextCursor === null ? null : readCursors.encode({ diff: diff.nextCursor }),
    };
    const inline = { patch: diff.patch, ...page };
    const large = diff.patch.length > INLINE_PATCH_MAX_CHARS;
    if (!large && !diff.omittedFileStats?.length) return inline;
    const files = patchFiles(diff.patch, diff.omittedFileStats);
    if (!large) return { ...inline, files };
    const name = patchFileName({ repository: ref.repository, number: ref.number, headSha, cursor });
    return yield* savePatch(attachmentsDir, name, diff.patch).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.map((patchFile) => ({ files, patchFile, ...page })),
      Effect.catch((cause) =>
        Effect.logWarning("failed to save a pull request patch", { cause }).pipe(
          Effect.as({ ...inline, files }),
        ),
      ),
    );
  });

  const readSections = Effect.fn("PullRequestsToolkit.readSections")(function* (
    ref: PullRequestRef,
    cwd: string,
    sections: ReadonlyArray<PullRequestReadSection>,
    includeResolved: boolean,
    cursor: ReadCursor | undefined,
    artifact: typeof PullRequestArtifactSelector.Type | undefined,
  ) {
    const wants = (section: PullRequestReadSection) => sections.includes(section);
    const diffCursor = cursor !== undefined && "diff" in cursor ? cursor.diff : undefined;
    const { detail, activity, diff } = yield* git
      .pullRequestRead({
        cwd,
        reference: ref,
        diff: wants("diff") ? { cursor: diffCursor } : undefined,
      })
      .pipe(Effect.mapError(forgeFailure));
    const continuation = cursor !== undefined && "artifacts" in cursor ? cursor : undefined;
    if (continuation && continuation.headSha !== detail.headSha) {
      return yield* new PullRequestCursorInvalidError({});
    }
    const artifacts =
      wants("artifacts") || artifact !== undefined
        ? yield* readArtifacts(
            ref,
            detail,
            continuation?.artifacts ?? 1,
            continuation?.artifact ?? artifact,
          )
        : undefined;
    const wantsThreads = wants("threads");
    const wantsComments = wants("comments");
    const fullComment =
      cursor !== undefined && "fullComment" in cursor ? cursor.fullComment : undefined;
    const page =
      fullComment !== undefined
        ? Option.some({
            threads: [],
            comments: activity.comments
              .filter((comment) => comment.id === fullComment)
              .map((comment) => readComment(comment, true)),
            next: null,
          })
        : wantsThreads || wantsComments
          ? Option.some(
              conversationPage(
                activity,
                cursor !== undefined && "threads" in cursor
                  ? cursor
                  : { threads: wantsThreads ? 0 : null, comments: wantsComments ? 0 : null },
                includeResolved,
              ),
            )
          : Option.none();
    const threadRests = Option.isSome(page)
      ? yield* Effect.forEach(page.value.threads, (thread) => restOfThread(ref, thread), {
          concurrency: 4,
        })
      : [];
    const checkRuns =
      cursor !== undefined && "checks" in cursor
        ? detail.checks
        : detail.checks.filter(isOpenCheck);
    const result: Omit<ReadPullRequestResult, "host" | "repository" | "number" | "url"> = {
      title: detail.title,
      state: detail.state,
      isDraft: detail.isDraft,
      ...(detail.visibility === undefined ? {} : { visibility: detail.visibility }),
      author: detail.author?.login ?? null,
      headBranch: detail.headBranch,
      baseBranch: detail.baseBranch,
      headSha: detail.headSha ?? null,
      mergeability: detail.mergeability,
      behindBy: detail.behindBy ?? null,
      autoMergeEnabled: detail.autoMergeEnabled ?? null,
      checks: checksSummary(detail.checks),
      unresolvedThreads: activity.reviewThreads.filter((thread) => !thread.isResolved).length,
      ...(activity.reviewThreadsTruncated === true ? { unresolvedThreadsTruncated: true } : {}),
      ...(wants("body") ? { body: detail.body } : {}),
      ...(wants("checks")
        ? {
            checkRuns: checkRuns.map(({ description, ...check }) =>
              description === null ? check : { ...check, description },
            ),
            ...(checkRuns.length === detail.checks.length
              ? {}
              : { passedAndSkippedRunsCursor: readCursors.encode({ checks: "all" }) }),
          }
        : {}),
      ...(artifacts === undefined ? {} : { artifacts }),
      ...(Option.isSome(page)
        ? {
            conversation: {
              ...(wantsThreads
                ? {
                    reviewThreads: page.value.threads.map((thread, index) => ({
                      id: thread.id,
                      path: thread.path,
                      line: thread.line,
                      isResolved: thread.isResolved,
                      isOutdated: thread.isOutdated,
                      comments: [...thread.comments, ...threadRests[index]!.comments].map(
                        (comment) => ({
                          author: comment.author?.login ?? null,
                          body: comment.body,
                          createdAt: comment.createdAt,
                          ...(comment.editedAt ? { editedAt: comment.editedAt } : {}),
                        }),
                      ),
                      moreComments: threadRests[index]!.moreComments,
                    })),
                  }
                : {}),
              ...(wantsComments
                ? {
                    ...(activity.currentApprovers === undefined
                      ? {}
                      : {
                          currentApprovers: activity.currentApprovers.map((actor) => actor.login),
                        }),
                    comments: page.value.comments,
                  }
                : {}),
              truncated:
                (wantsComments && activity.commentsTruncated) ||
                (wantsThreads && activity.reviewThreadsTruncated === true),
              nextCursor: page.value.next === null ? null : readCursors.encode(page.value.next),
            },
          }
        : {}),
      ...(Option.isSome(diff)
        ? { diff: yield* readDiff(ref, detail.headSha ?? null, diffCursor, diff.value) }
        : {}),
    };
    return result;
  });

  const linkToThread = Effect.fn("PullRequestsToolkit.linkToThread")(function* (
    thread: OrchestrationV2ThreadShell,
    target: ResolvedTarget,
  ) {
    if ((yield* threadLinksTo(thread, target)).length > 0) return;
    yield* engine
      .dispatch({
        type: "thread.pull-request.link",
        commandId: yield* commandId("mcp-pr-create", thread.id),
        threadId: thread.id,
        host: target.host,
        repository: target.repository,
        number: target.number,
        url: target.url,
        source: "created",
      })
      .pipe(Effect.catchCause(dispatchFailure(PullRequestLinkFailedError)));
  });

  return {
    link_pull_request: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestLinkFailedError, input.threadId);
        const next =
          thread.lineage.relationshipToParent === "subagent"
            ? { next: CHILD_PULL_REQUEST_REPORT_NEXT }
            : {};
        const project = yield* projectOf(thread, PullRequestLinkFailedError);
        const target = yield* targetOf(thread, input, project);
        const existing = yield* threadLinksTo(thread, target);
        if (existing.length > 0) {
          // The sweep skips settled threads, so a relink is how an agent refreshes a stale state.
          yield* Effect.forEach(existing, pullRequestSync.requestSync, { discard: true });
          return { ...target, alreadyLinked: true, ...next };
        }
        const alreadyLinked = yield* engine
          .dispatch({
            type: "thread.pull-request.link",
            commandId: yield* commandId("mcp-pr-link", thread.id),
            threadId: thread.id,
            host: target.host,
            repository: target.repository,
            number: target.number,
            url: target.url,
            source: "agent",
          })
          .pipe(
            Effect.as(false),

            Effect.catchCause(dispatchFailure(PullRequestLinkFailedError)),
          );
        return { ...target, alreadyLinked, ...next };
      }),
    ),
    link_pull_requests: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestLinkFailedError, input.threadId);
        const targets: Array<ResolvedTarget> = [];
        const invalidUrls: Array<string> = [];
        for (const url of input.urls) {
          const target = yield* targetOf(thread, { url }, undefined).pipe(Effect.option);
          if (Option.isNone(target)) invalidUrls.push(url);
          else if (!targets.some((seen) => threadPullRequestKeysEqual(seen, target.value)))
            targets.push(target.value);
        }
        const fresh: Array<ResolvedTarget> = [];
        const alreadyLinked: Array<ResolvedTarget> = [];
        const existing: Array<ThreadPullRequestLink> = [];
        for (const target of targets) {
          const links = yield* threadLinksTo(thread, target);
          if (links.length === 0) fresh.push(target);
          else {
            alreadyLinked.push(target);
            existing.push(...links);
          }
        }
        yield* Effect.forEach(fresh, (target) =>
          Effect.gen(function* () {
            yield* engine.dispatch({
              type: "thread.pull-request.link",
              commandId: yield* commandId("mcp-pr-link", thread.id),
              threadId: thread.id,
              host: target.host,
              repository: target.repository,
              number: target.number,
              url: target.url,
              source: "agent",
            });
          }).pipe(Effect.catchCause(dispatchFailure(PullRequestLinkFailedError))),
        );
        yield* Effect.forEach(existing, pullRequestSync.requestSync, { discard: true });
        const byRepository = (prs: ReadonlyArray<ResolvedTarget>) =>
          [...Map.groupBy(prs, (pr) => `${pr.host}/${pr.repository}`).values()].map((group) => ({
            host: group[0]!.host,
            repository: group[0]!.repository,
            numbers: group.map((pr) => pr.number),
          }));
        return {
          linked: byRepository(fresh),
          alreadyLinked: byRepository(alreadyLinked),
          linkedCount: targets.length,
          ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
          ...(thread.lineage.relationshipToParent === "subagent"
            ? { next: CHILD_PULL_REQUEST_REPORT_NEXT }
            : {}),
        };
      }),
    ),
    unlink_pull_request: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestUnlinkFailedError, input.threadId);
        const project = yield* projectOf(thread, PullRequestUnlinkFailedError);
        const target = yield* targetOf(thread, input, project);
        const linked = yield* threadLinksTo(thread, target);
        if (linked.length === 0)
          return {
            host: target.host,
            repository: target.repository,
            number: target.number,
            wasLinked: false,
            next: UNLINKED_PULL_REQUEST_NEXT,
          };
        const unlinked = yield* Effect.forEach(linked, ({ host, repository, number }) =>
          Effect.gen(function* () {
            yield* engine.dispatch({
              type: "thread.pull-request.unlink",
              commandId: yield* commandId("mcp-pr-unlink", thread.id),
              threadId: thread.id,
              host,
              repository,
              number,
            });
            return true;
          }).pipe(Effect.catchCause(dispatchFailure(PullRequestUnlinkFailedError))),
        );
        return {
          host: target.host,
          repository: target.repository,
          number: target.number,
          wasLinked: unlinked.includes(true),
          next: UNLINKED_PULL_REQUEST_NEXT,
        };
      }),
    ),
    unlink_pull_requests: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestUnlinkFailedError, input.threadId);
        const visible = visibleThreadPullRequests(threadPullRequestsOf(thread));
        const matching = visible.flatMap((link) => {
          const state = link.snapshot?.state;
          return state !== undefined && input.states.includes(state)
            ? [{ ...normalizeThreadPullRequestKey(link), state }]
            : [];
        });
        yield* Effect.forEach(matching, ({ host, repository, number }) =>
          Effect.gen(function* () {
            yield* engine.dispatch({
              type: "thread.pull-request.unlink",
              commandId: yield* commandId("mcp-pr-unlink", thread.id),
              threadId: thread.id,
              host,
              repository,
              number,
            });
          }).pipe(Effect.catchCause(dispatchFailure(PullRequestUnlinkFailedError))),
        );
        // Numbers grouped by repository and state keep a large batch's result small.
        const groups = Map.groupBy(matching, (pr) => `${pr.host}/${pr.repository}/${pr.state}`);
        return {
          unlinked: [...groups.values()].map((prs) => ({
            host: prs[0]!.host,
            repository: prs[0]!.repository,
            state: prs[0]!.state,
            numbers: prs.map((pr) => pr.number),
          })),
          unlinkedCount: matching.length,
          remaining: visible.length - matching.length,
        };
      }),
    ),
    list_thread_pull_requests: McpToolAccess.reads((input) =>
      requireThread(PullRequestListFailedError, input.threadId).pipe(
        Effect.map((thread) => listThreadPullRequests(thread, input.cursor, input.states)),
      ),
    ),
    watch_pull_request: writesThread((input) => setWatching(input, true)),
    unwatch_pull_request: writesThread((input) => setWatching(input, false)),
    write_pull_request_guides: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const located = yield* locateAll(input.pullRequests);
        const guides = yield* Effect.forEach(
          located,
          (entry) =>
            Effect.gen(function* () {
              if (entry.target === null) {
                return {
                  host: entry.input.host ?? "",
                  repository: entry.input.repository ?? "",
                  number: entry.input.number ?? 0,
                  url: entry.input.url ?? "",
                  outcome: "failed" as const,
                  detail: entry.failure,
                };
              }
              const identity = {
                host: entry.target.host,
                repository: entry.target.repository,
                number: entry.target.number,
                url: entry.target.url,
              };
              if (entry.project === undefined) {
                return {
                  ...identity,
                  outcome: "failed" as const,
                  detail: new PullRequestProjectNotFoundError({
                    repository: entry.target.repository,
                  }).message,
                };
              }
              return yield* reviewGuides.generate(guideReference(entry.project, entry.target)).pipe(
                Effect.map((result) => ({
                  ...identity,
                  outcome: result.started ? ("started" as const) : ("running" as const),
                  detail: null,
                })),
                Effect.catch((error) =>
                  Effect.succeed({
                    ...identity,
                    outcome: "failed" as const,
                    detail: guideFailureDetail(error),
                  }),
                ),
              );
            }),
          { concurrency: 4 },
        );
        return { guides };
      }),
    ),
    read_pull_request_guide: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.requireMcpCapability("pull-requests");
        let named: Parameters<typeof locateAll>[0][number] = input;
        if (scope.thread !== undefined && !namesPullRequest(input)) {
          const thread = yield* requireThread(PullRequestForgeError, undefined, false);
          named = yield* branchTarget(thread, yield* projectOf(thread, PullRequestForgeError));
        }
        const [entry] = yield* locateAll([named]);
        if (entry !== undefined && entry.target === null) {
          return yield* new PullRequestGuideFailedError({ detail: entry.failure ?? "" });
        }
        // Hosts readable without a checkout (GitHub, Bitbucket, Forgejo) are read through the
        // caller's project; PullRequestService decides whether the host allows that.
        const project = entry?.project ?? entry?.callerProject;
        if (entry === undefined || entry.target === null || project === undefined) {
          return yield* new PullRequestProjectNotFoundError({
            repository: entry?.target.repository ?? input.repository ?? "",
          });
        }
        const target = entry.target;
        const result = yield* reviewGuides.get(guideReference(project, target)).pipe(
          Effect.mapError((error) =>
            entry.project === undefined &&
            error._tag === "PullRequestUnavailableError" &&
            (error.reason === "provider-unsupported" ||
              error.reason === "repository-without-project")
              ? new PullRequestProjectNotFoundError({ repository: target.repository })
              : new PullRequestGuideFailedError({
                  detail: guideFailureDetail(error),
                  cause: error,
                }),
          ),
        );
        return {
          host: entry.target.host,
          repository: entry.target.repository,
          number: entry.target.number,
          url: entry.target.url,
          guide: result.guide,
          run: result.run,
          currentHeadSha: result.currentHeadSha,
          stale:
            result.guide !== null &&
            result.currentHeadSha !== null &&
            result.guide.headSha !== result.currentHeadSha,
        };
      }),
    ),
    pull_request_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const cursor =
          input.cursor === undefined ? undefined : yield* readCursors.decode(input.cursor);
        const { thread, project, target, ref } = yield* locate(input);
        // A cursor continues the one section it came from, with that read's options.
        const sections: ReadonlyArray<PullRequestReadSection> =
          cursor === undefined
            ? (input.include ?? [])
            : "diff" in cursor
              ? ["diff"]
              : "artifacts" in cursor
                ? ["artifacts"]
                : "checks" in cursor
                  ? ["checks"]
                  : "fullComment" in cursor
                    ? ["comments"]
                    : [
                        ...(cursor.threads === null ? [] : (["threads"] as const)),
                        ...(cursor.comments === null ? [] : (["comments"] as const)),
                      ];
        const includeResolved =
          cursor !== undefined && "includeResolved" in cursor
            ? cursor.includeResolved
            : input.includeResolved === true;
        return {
          ...identityOf(target),
          ...(yield* readSections(
            ref,
            thread.worktreePath ?? project.workspaceRoot,
            sections,
            includeResolved,
            cursor,
            cursor === undefined ? input.artifact : undefined,
          )),
        };
      }).pipe(pullRequests.withSharedProjectReads),
    ),
    pull_request_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestForgeError, undefined, false);
        const listed = yield* pullRequests
          .list({
            projectId: thread.projectId,
            state: input.state ?? "open",
            involvement: input.involvement ?? "all",
            limit: input.limit ?? 30,
            cutToLimit: true,
            brief: true,
            ...(input.query === undefined ? {} : { query: input.query }),
            ...(input.cursor === undefined
              ? {}
              : { cursors: yield* listCursors.decode(input.cursor) }),
          })
          .pipe(Effect.mapError(forgeFailure));
        const failure = listed.errors[0];
        if (listed.entries.length === 0 && failure !== undefined) {
          return yield* new PullRequestForgeError({
            detail: failure.message,
            ...(failure.reason === undefined ? {} : { reason: failure.reason }),
          });
        }
        const unsearchedHosts = listed.providers.flatMap((provider) =>
          provider.searchesOnHost ? [] : [provider.host],
        );
        const nextCursor =
          Object.keys(listed.nextCursors).length === 0
            ? null
            : listCursors.encode(listed.nextCursors);
        const notes = [
          ...(input.query === undefined || unsearchedHosts.length === 0
            ? []
            : [
                `query was not applied on ${unsearchedHosts.join(", ")}, which cannot search PRs. PRs from there may not match: check each one${nextCursor === null ? "" : ", and follow nextCursor for more"}.`,
              ]),
          ...listed.errors.map((error) => error.message),
          ...(failure === undefined ? [] : ["PRs may be missing from this list."]),
          ...(listed.ended ?? []).map(({ host, repository }) =>
            endedNote({
              name: repository,
              rows: "PRs",
              cursorField: nextCursor === null ? null : "nextCursor",
              searches: !unsearchedHosts.includes(host),
              query: input.query,
              state: input.state,
              limit: input.limit,
            }),
          ),
        ];
        return {
          pullRequests: listed.entries.map((entry) => ({
            number: entry.number,
            title: entry.title,
            url: entry.url,
            author: entry.author?.login ?? null,
            headBranch: entry.headBranch,
            baseBranch: entry.baseBranch,
            state: entry.state,
            isDraft: entry.isDraft,
            reviewDecision: entry.reviewDecision ?? null,
            checksState: entry.checksState ?? null,
            updatedAt: entry.updatedAt,
          })),
          truncated: listed.truncated,
          nextCursor,
          ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
        };
      }),
    ),
    pull_request_create: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(PullRequestForgeError, undefined, false).pipe(
          Effect.mapError(projectUnreadable),
        );
        const project = yield* projectOf(thread, PullRequestForgeError).pipe(
          Effect.mapError(projectUnreadable),
        );
        if (project === undefined) {
          return yield* new PullRequestProjectNotFoundError({ repository: "" });
        }
        const cwd = yield* pullRequestCwd(thread, project);
        const create = (
          pushHooks?: Parameters<
            GitManager.GitManager["Service"]["createPullRequest"]
          >[0]["pushHooks"],
        ) =>
          git
            .createPullRequest({
              cwd,
              headBranch: input.head,
              projectId: project.id,
              title: input.title,
              body: input.body,
              baseBranch: input.base,
              draft: input.draft,
              private: input.private,
              labels: input.labels,
              pushHooks,
            })
            .pipe(
              Effect.mapError((error) =>
                isPushHooksUnapproved(error)
                  ? error
                  : isPullRequestNotOpened(error)
                    ? createFailure(error, `${error.message} ${error.cause.message}`)
                    : createFailure(error),
              ),
            );
        // The repository's push hooks are its owner's code. Below Full access the agent's own
        // commands wait for a person, so these do too: by the rule a worktree's commands follow.
        const fullAccess =
          TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode) ===
          "permitted";
        let hooksSkipped = false;
        const createOnceApproved = Effect.gen(function* () {
          // A client asked by the last call's answer is back with the reply. It is read before
          // any push: a decline pushes nothing, whatever the hooks are by now.
          const reply = yield* McpClientInput.answered("push-hooks");
          if (reply !== undefined && reply.answer !== "accepted") {
            return yield* pushHooksRefused(reply.answer);
          }
          const approved = reply === undefined ? undefined : pushHooksRequestOf(reply.state);
          let approvedDigest: string | null = approved?.digest ?? null;
          // A hook edited while the person reads the question is asked about again; the limit
          // bounds one that keeps changing.
          for (let requests = approved?.request ?? 0; ; requests++) {
            const outcome:
              | GitManager.GitCreatePullRequestResult
              | GitManager.GitPushHooksUnapprovedError = yield* create({ approvedDigest }).pipe(
              Effect.catchTags({
                GitPushHooksUnapprovedError: (unapproved) => Effect.succeed(unapproved),
              }),
            );
            if (!isPushHooksUnapproved(outcome)) return outcome;
            if (requests >= PUSH_HOOKS_MAX_REQUESTS) {
              return yield* new PullRequestForgeError({
                local: "push-hooks-changing",
                detail: PUSH_HOOKS_KEPT_CHANGING,
              });
            }
            const pushHooks = pushHooksNamed(cwd, outcome);
            const answer = yield* McpClientInput.askApproval({
              key: "push-hooks",
              state: pushHooksRequestState(outcome, requests + 1),
              message: pushHooksQuestion(pushHooks, outcome),
              pushHooks,
            });
            if (answer === "accepted") {
              approvedDigest = outcome.digest;
              continue;
            }
            if (answer === "unavailable") {
              hooksSkipped = true;
              return yield* create("off").pipe(
                Effect.catchTags({ GitPushHooksUnapprovedError: createFailure }),
              );
            }
            return yield* answer === "asked"
              ? // Never read: the question is this call's answer.
                new PullRequestForgeError({ detail: "Waiting for approval." })
              : pushHooksRefused(answer);
          }
        });
        const created = yield* fullAccess
          ? create().pipe(Effect.catchTags({ GitPushHooksUnapprovedError: createFailure }))
          : createOnceApproved;
        if (created.url === undefined) {
          return yield* new PullRequestForgeError({
            detail: `The host accepted the PR but does not list it yet. Find it with pull_request_list.${created.notDrafted === undefined ? "" : " It was not made a draft."}`,
          });
        }
        const target = yield* resolveTarget({ url: created.url }, project);
        yield* linkToThread(thread, target);
        // Best effort: the PR is open either way, and a plain chain still merges layer by layer.
        // A PR just opened into the default branch has nothing below it to stack on.
        const stacked =
          input.stack === false ||
          (created.status === "created" && created.intoDefaultBranch === true)
            ? null
            : yield* pullRequests
                .linkStack({
                  projectId: project.id,
                  host: target.host,
                  repository: target.repository,
                  number: target.number,
                })
                .pipe(Effect.result);
        const stack = stacked !== null && Result.isSuccess(stacked) ? stacked.success : null;
        const notes = [
          ...(stacked !== null && Result.isFailure(stacked)
            ? [`It is open, but not in a native stack: ${stacked.failure.message}`]
            : []),
          ...(hooksSkipped ? [PUSH_HOOKS_SKIPPED] : []),
          ...(created.labelsAdded === false ? [LABELS_NOT_ADDED] : []),
          ...(created.notDrafted === undefined
            ? []
            : [
                `It is open, and was not made a draft: ${created.notDrafted} Say so, and leave it open.`,
              ]),
        ];
        return {
          ...identityOf(target),
          headBranch: created.headBranch,
          created: created.status === "created",
          ...(stack === null
            ? {}
            : {
                stack: {
                  number: stack.number,
                  url: stack.url,
                  numbers: stack.layers.map((layer) => layer.number),
                },
              }),
          ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
          next:
            thread.lineage.relationshipToParent === "subagent"
              ? CHILD_PULL_REQUEST_REPORT_NEXT
              : OPENED_PULL_REQUEST_NEXT,
        };
      }),
    ),
    pull_request_update: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        if (
          input.title === undefined &&
          input.body === undefined &&
          input.ready === undefined &&
          input.state === undefined &&
          input.addLabels === undefined &&
          input.removeLabels === undefined &&
          input.requestReviewers === undefined
        ) {
          return yield* new PullRequestNothingToDoError({
            detail: "Pass title, body, ready, state, addLabels, removeLabels, or requestReviewers.",
          });
        }
        const { target, ref } = yield* locate(input);
        if (input.title !== undefined || input.body !== undefined) {
          yield* pullRequests
            .update({
              ...ref,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.body === undefined ? {} : { body: input.body }),
            })
            .pipe(Effect.mapError(forgeFailure));
        }
        for (const [labels, applied] of [
          [input.addLabels, true],
          [input.removeLabels, false],
        ] as const) {
          if (labels !== undefined) {
            yield* pullRequests
              .setLabels({ ...ref, labels, applied })
              .pipe(Effect.mapError(forgeFailure));
          }
        }
        if (input.requestReviewers !== undefined) {
          const reviewers = yield* Effect.forEach(input.requestReviewers, (name) =>
            reviewerNamed(ref, name),
          );
          yield* pullRequests
            .requestReviewers({ ...ref, reviewers, requested: true })
            .pipe(Effect.mapError(forgeFailure));
        }
        if (input.ready !== undefined) {
          yield* pullRequests
            .runAction({ ...ref, action: input.ready ? "ready" : "draft" })
            .pipe(Effect.mapError(forgeFailure));
        }
        if (input.state !== undefined) {
          yield* pullRequests
            .runAction({ ...ref, action: input.state === "closed" ? "close" : "reopen" })
            .pipe(Effect.mapError(forgeFailure));
        }
        return identityOf(target);
      }),
    ),
    pull_request_respond: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        if (
          input.body === undefined &&
          (input.reviewThreadId === undefined || input.resolved === undefined)
        ) {
          return yield* new PullRequestNothingToDoError({
            detail: "Pass body, or reviewThreadId with resolved.",
          });
        }
        if (input.reviewThreadId === undefined && input.resolved !== undefined) {
          return yield* new PullRequestNothingToDoError({
            detail: "resolved needs reviewThreadId.",
          });
        }
        const { target, ref } = yield* locate(input);
        const { body, resolved, reviewThreadId } = input;
        if (reviewThreadId !== undefined) {
          const { resolutionError } = yield* pullRequests
            .respondToThread({
              ...ref,
              threadId: reviewThreadId,
              ...(body === undefined ? {} : { body }),
              ...(resolved === undefined ? {} : { resolved }),
            })
            .pipe(Effect.mapError(forgeFailure));
          if (resolutionError !== undefined) {
            return yield* new PullRequestForgeError({
              // A retry with the body would post the reply twice.
              detail: `The reply was posted, but setting resolved failed: ${resolutionError.message} Retry without body.`,
              ...forgeFailureReason(resolutionError),
              cause: resolutionError,
            });
          }
        } else if (body !== undefined) {
          yield* pullRequests.comment({ ...ref, body }).pipe(Effect.mapError(forgeFailure));
        }
        return {
          ...identityOf(target),
          replied: body !== undefined,
          resolved: resolved ?? null,
        };
      }),
    ),
    pull_request_review: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        if (input.verdict === "approve" && input.expectedHeadSha === undefined) {
          return yield* new PullRequestForgeError({
            detail:
              "Approving needs expectedHeadSha: the headSha pull_request_read reported for the commits you reviewed.",
          });
        }
        const { target, ref } = yield* locate(input);
        const comments = yield* reviewComments(ref, input.comments ?? []);
        yield* pullRequests
          .submitReview({
            ...ref,
            verdict: input.verdict,
            body: input.body ?? "",
            comments,
            ...(input.expectedHeadSha === undefined
              ? {}
              : { expectedHeadSha: input.expectedHeadSha }),
          })
          .pipe(Effect.mapError(forgeFailure));
        return identityOf(target);
      }),
    ),
    pull_request_merge: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const { thread, target, ref } = yield* locate(input);
        const landsStack = yield* pullRequests.mergeLandsStack(ref);
        const stack =
          input.stack === true && !landsStack ? yield* stackMergeScope(ref, input) : undefined;
        // Some hosts merge lower layers implicitly and remove them from the stack as they land.
        let layers: ReadonlyArray<{ readonly number: number }> = stack?.expectedStackHeads ?? [
          target,
        ];
        if (landsStack) {
          // Without a choice, a failed read must not refuse the merge.
          const implicit = yield* pullRequests
            .stack(ref, { bypassCache: true, includeDetails: false })
            .pipe(
              Effect.catch((error) =>
                input.settleThread === undefined
                  ? Effect.succeed(null)
                  : Effect.fail(forgeFailure(error)),
              ),
            );
          const end = implicit?.layers.findIndex((layer) => layer.number === target.number) ?? -1;
          if (implicit && end > 0) {
            layers = [
              ...implicit.layers.slice(0, end).filter((layer) => layer.state === "open"),
              target,
            ];
          }
        }
        const merged = layers.map(({ number }) => ({ ...target, number }));
        // Settling and watches look a merge up by the saved link, which can still name a proxy.
        const links = yield* Effect.forEach(merged, (layer) => threadLinksTo(thread, layer));
        const mergedKeys = new Map(
          [...merged, ...links.flat()].map(({ host, repository, number }) => [
            threadPullRequestKeyOf({ host, repository, number }),
            { host, repository, number },
          ]),
        );
        const merge = pullRequests
          .runAction({
            replyWithSummary: true,
            ...ref,
            action: input.auto === true ? "enable-auto-merge" : "merge",
            expectedHeadSha: input.expectedHeadSha,
            ...(input.method === undefined ? {} : { mergeMethod: input.method }),
            ...stack,
          })
          .pipe(Effect.mapError(forgeFailure));
        // The host merges later for `auto`, which is news to the thread.
        const summary = yield* input.auto === true
          ? merge
          : agentEnds.trackMerge(thread.id, new Set(mergedKeys.keys()), merge);
        // Save the choice even when the host queued the merge or its read-back fails.
        // A local error after acceptance must never invite another merge.
        const { settleThread } = input;
        const saved = yield* commandId("merge-settlement", thread.id).pipe(
          Effect.flatMap((id) =>
            engine.dispatch({
              type: "thread.pull-request.merge-settlement",
              commandId: id,
              threadId: thread.id,
              pullRequests: [...mergedKeys.values()],
              settleThread: settleThread ?? null,
            }),
          ),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Failed to save the thread preference after the host accepted the merge request",
              { threadId: thread.id, ...identityOf(target), settleThread },
              cause,
            ).pipe(Effect.as(settleThread === undefined)),
          ),
        );
        const identity = {
          ...identityOf(target),
          ...(!saved
            ? {
                next:
                  "The host accepted the merge request but the thread preference was not saved. Do not merge again. " +
                  (settleThread === false
                    ? "Use t3_thread_organize unsettle to keep the thread open."
                    : "This thread may stay open."),
              }
            : {}),
        };
        const mergeResult = (state: PullRequestState) => ({
          ...identity,
          state,
          ...(saved && settleThread !== false && state === "merged"
            ? { next: PULL_REQUEST_ENDED_CLOSING }
            : {}),
        });
        if (summary?.state === "merged") return mergeResult(summary.state);
        // The host has acted by now, so a failed read is not a failed merge: an error here
        // would invite a second merge.
        return yield* pullRequests.summary({ ...ref, allowStale: false }).pipe(
          Effect.match({
            onSuccess: ({ state }) => mergeResult(state),
            onFailure: (error) => ({
              ...identity,
              state: null,
              note: `${input.auto === true ? "Auto-merge is on" : "The host accepted the merge"}, but reading the PR afterwards failed: ${error.message} Do not ${input.auto === true ? "enable it" : "merge"} again. pull_request_read shows its state.`,
            }),
          }),
        );
      }),
    ),
    ci_logs: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { target, ref } = yield* locate(input);
        const checks = yield* pullRequests
          .checkLogs({
            ...ref,
            tailLines: input.tailLines ?? 200,
            ...(input.check === undefined ? {} : { check: input.check }),
          })
          .pipe(Effect.mapError(forgeFailure));
        return { ...identityOf(target), checks };
      }),
    ),
    ci_rerun: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const { thread, target, ref } = yield* locate(input);
        const checks = yield* pullRequests
          .rerunChecks({ ...ref, ...(input.check === undefined ? {} : { check: input.check }) })
          .pipe(Effect.mapError(forgeFailure));
        // Like a push, a rerun makes a watch's finished checks stale, so the thread keeps working
        // until a read sees them run. The rerun already happened, so a failed reopen only logs.
        if (
          checks.some((check) => check.rerun) &&
          threadPullRequestsOf(thread).some((link) => link.watch?.checksPending !== undefined)
        ) {
          yield* engine
            .dispatch({
              type: "thread.pull-request-watch.checks-reopen",
              commandId: yield* commandId("mcp-ci-rerun-checks", thread.id),
              threadId: thread.id,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("reopening a watch's checks after a rerun failed", cause),
              ),
            );
        }
        return { ...identityOf(target), checks };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof PullRequestsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(PullRequestsToolkit, make);

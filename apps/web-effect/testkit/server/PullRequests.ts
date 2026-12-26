import {
  type PullRequestListEntry,
  type PullRequestListProjectError,
  type PullRequestStack,
  PullRequestUnavailableError,
} from "@t3tools/contracts/pullRequest";
import { type PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import {
  actor,
  GITHUB,
  type MemoryPullRequest,
  memoryLabelCandidates,
  memoryReviewGuide,
  toggleReaction,
} from "../fixtures/SourceControl.ts";
import { type ServerContext, endpoints, serve } from "./Context.ts";
import type { FakeShell } from "./Shell.ts";

/** The pull requests the server's source control hosts report. */
export interface PullRequestsOptions {
  /** Rows only the list knows, newest first; none unless set (see `fixtures/PullRequests.ts`). */
  readonly entries?: ReadonlyArray<PullRequestListEntry>;
  /** Pull requests the host holds whole: their detail, activity and patch (`fixtures/SourceControl.ts`). */
  readonly hosted?: ReadonlyArray<MemoryPullRequest>;
  /** The viewer's approval only advises: they lack write access to the repository. */
  readonly approvalAdvisory?: boolean;
  /** The host holds its activity reads until `releaseActivity`, as a slow host does. */
  readonly holdActivity?: boolean;
  /** The projects whose hosts refused a search, for every search (a query) the list sends. */
  readonly searchErrors?: ReadonlyArray<PullRequestListProjectError>;
  /** The projects whose hosts could not be reached, for every list read, searched or not. */
  readonly listErrors?: ReadonlyArray<PullRequestListProjectError>;
  /**
   * Rows per list page, as a host reads them; unset answers every row in one page. A query is
   * matched within the page read, as the server does for hosts that do not search themselves.
   */
  readonly pageSize?: number;
}

const VIEWER = "julius";
/** The one cursor the paged list answers with: the offset of the next page. */
const PAGE_CURSOR = "proj-1";
// What the viewer writes is stamped after the hosted data, as the host stamps it now.
const NOW = "2026-11-27T00:00:00.000Z";
const notFound = () =>
  Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" }));

/**
 * The host's pull requests as the server relays them: listed and searched, read whole, and changed
 * by the viewer's comments, reviews, reactions, labels and actions.
 */
export const install = (
  ctx: ServerContext,
  shell: FakeShell,
  options: PullRequestsOptions = {},
) => {
  const hosted = new Map((options.hosted ?? []).map((pr) => [pr.entry.number, pr]));
  const entries = () => [...[...hosted.values()].map((pr) => pr.entry), ...(options.entries ?? [])];
  const entryOf = (ref: { readonly repository: string; readonly number: number }) =>
    entries().find((entry) => entry.repository === ref.repository && entry.number === ref.number);
  let ids = 0;
  const nextId = (prefix: string) => `${prefix}-${ctx.idPrefix}-${++ids}`;
  /** Reads a held pull request, or fails as the host does for one it does not have. */
  const read = <A>(ref: { readonly number: number }, f: (pr: MemoryPullRequest) => A) => {
    const pr = hosted.get(ref.number);
    if (pr === undefined) {
      ctx.miss(`pull request #${ref.number}, which the host does not hold`);
      return notFound();
    }
    return Effect.succeed(f(pr));
  };
  const edit = (
    ref: { readonly number: number },
    f: (pr: MemoryPullRequest) => MemoryPullRequest,
  ) => read(ref, (pr) => void hosted.set(ref.number, f(pr)));
  const withActivity = (
    pr: MemoryPullRequest,
    activity: Partial<MemoryPullRequest["activity"]>,
  ) => ({
    ...pr,
    activity: { ...pr.activity, ...activity },
  });
  const withState = (
    pr: MemoryPullRequest,
    state: PullRequestListEntry["state"],
    isDraft: boolean,
  ) => ({
    ...pr,
    entry: { ...pr.entry, state, isDraft },
    detail: { ...pr.detail, state, isDraft },
  });

  let listsFail = false;
  const lists = answer(ctx.host, WS_METHODS.pullRequestsList, (input) => {
    const { query, state, involvement } = input;
    const q = query?.toLowerCase();
    if (listsFail) {
      return Effect.fail(new PullRequestUnavailableError({ reason: "cli-unauthenticated" }));
    }
    const listed = entries().filter(
      (entry) => state === undefined || state === "all" || entry.state === state,
    );
    const start = Number(input.cursors?.[PAGE_CURSOR] ?? 0);
    const end = options.pageSize === undefined ? listed.length : start + options.pageSize;
    const truncated = end < listed.length;
    return Effect.succeed({
      viewers: hosted.size === 0 ? {} : { "github.com": VIEWER },
      providers:
        hosted.size === 0
          ? []
          : [
              {
                host: "github.com",
                kind: GITHUB,
                searchesOnHost: false,
                projectCount: 1,
                configured: true,
                detail: null,
              },
            ],
      entries: listed
        .slice(start, end)
        .filter((entry) =>
          involvement === "authored"
            ? entry.author?.login === VIEWER
            : involvement === "reviewing"
              ? entry.viewerReviewRequested
              : true,
        )
        .filter(
          (entry) =>
            q === undefined ||
            `#${entry.number} ${entry.title} ${entry.headBranch} ${entry.baseBranch}`
              .toLowerCase()
              .includes(q),
        ),
      errors: [
        ...(options.listErrors ?? []),
        ...(q === undefined ? [] : (options.searchErrors ?? [])),
      ],
      truncated,
      nextCursors: truncated ? { [PAGE_CURSOR]: String(end) } : {},
    });
  });
  // A refresh asks the hosts again; the next reads answer it.
  answer(ctx.host, WS_METHODS.pullRequestsInvalidate, () => undefined);
  // The diff counts the list asks for after it shows, from the entries the host knows.
  answer(ctx.host, WS_METHODS.pullRequestsListStats, ({ refs }) => ({
    stats: refs.flatMap((ref) => {
      const entry = entryOf(ref);
      return entry === undefined
        ? []
        : [
            {
              projectId: ref.projectId,
              host: entry.host,
              repository: entry.repository,
              number: entry.number,
              additions: entry.additions ?? 0,
              deletions: entry.deletions ?? 0,
            },
          ];
    }),
  }));
  // A row's live status, read from the host as the list has the pull request.
  const summaries = answer(ctx.host, WS_METHODS.pullRequestsSummary, (ref) => {
    const entry = entryOf(ref);
    if (entry === undefined) {
      ctx.miss(`pull request summary of ${ref.repository}#${ref.number}`);
      return Effect.fail(new PullRequestUnavailableError({ reason: "provider-unsupported" }));
    }
    return Effect.succeed({
      provider: entry.provider,
      projectId: ref.projectId,
      repository: entry.repository,
      number: entry.number,
      title: entry.title,
      url: entry.url,
      state: entry.state,
      isDraft: entry.isDraft,
      headBranch: entry.headBranch,
      baseBranch: entry.baseBranch,
      updatedAt: entry.updatedAt,
      author: entry.author,
    });
  });
  subscription(ctx.host, WS_METHODS.pullRequestsSubscribeRefreshes);

  answer(ctx.host, WS_METHODS.pullRequestsFilterOptions, () => ({
    labels: memoryLabelCandidates,
    authors: [
      ...new Map(
        entries().flatMap((entry) => (entry.author ? [[entry.author.login, entry.author]] : [])),
      ).values(),
    ],
    references: entries().map((entry) => ({
      reference: `#${entry.number}`,
      kind: "change-request" as const,
      number: entry.number,
      title: entry.title,
      state: entry.state,
    })),
    truncated: false,
  }));
  // A link's hover card: the hosted pull request's headline.
  answer(ctx.host, WS_METHODS.pullRequestsPreview, (ref) =>
    read(ref, ({ detail }) => ({
      projectId: ref.projectId,
      repository: detail.repository,
      number: detail.number,
      title: detail.title,
      url: detail.url,
      author: detail.author,
      state: detail.state,
      isDraft: detail.isDraft,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
    })),
  );
  answer(ctx.host, WS_METHODS.pullRequestsDetail, (ref) =>
    read(ref, (pr) =>
      options.approvalAdvisory === true
        ? {
            ...pr.detail,
            viewerPermissions: { ...pr.detail.viewerPermissions, approvalAdvisory: true },
          }
        : pr.detail,
    ),
  );
  const activityHeld = Deferred.makeUnsafe<void>();
  if (options.holdActivity !== true) Deferred.doneUnsafe(activityHeld, Exit.void);
  answer(ctx.host, WS_METHODS.pullRequestsActivity, (ref) =>
    Effect.andThen(
      Deferred.await(activityHeld),
      read(ref, (pr) => pr.activity),
    ),
  );
  answer(ctx.host, WS_METHODS.pullRequestsArtifacts, (ref) =>
    read(ref, () => ({ items: [], hasNextPage: false })),
  );
  answer(ctx.host, WS_METHODS.pullRequestsFilesViewed, (ref) =>
    read(ref, (pr) => ({
      files: pr.viewed.map((path) => ({ path, state: "viewed" as const })),
      truncated: false,
    })),
  );
  answer(ctx.host, WS_METHODS.pullRequestsSetFilesViewed, (input) =>
    edit(input, (pr) => {
      const viewed = new Set(pr.viewed);
      for (const file of input.files) {
        if (file.viewed) viewed.add(file.path);
        else viewed.delete(file.path);
      }
      return { ...pr, viewed: [...viewed] };
    }),
  );
  serve(ctx, endpoints.pullRequests.endpoints.diff, ({ body }) => {
    const { number } = JSON.parse(body ?? "{}") as { readonly number: number };
    const pr = hosted.get(number);
    if (pr === undefined) ctx.miss(`the diff of pull request #${number}`);
    return Effect.succeed({ patch: pr?.patch ?? "", truncated: false, nextCursor: null });
  });
  // The server's threads that link the pull request.
  answer(ctx.host, WS_METHODS.pullRequestsLinkedThreads, (ref) => ({
    threads: shell
      .current()
      .threads.filter((row) =>
        (row.pullRequests ?? []).some(
          (link) => link.repository === ref.repository && link.number === ref.number,
        ),
      )
      .map((row) => ({
        id: row.id,
        projectId: row.projectId,
        title: row.title,
        archivedAt: null,
      })),
  }));
  answer(ctx.host, WS_METHODS.pullRequestsThreadComments, ({ cursor }) => ({
    comments:
      cursor === "rt-1-page-2"
        ? [
            {
              id: "rtc-older-1",
              author: actor(VIEWER),
              body: "It does, through AppServicesLive.",
              createdAt: "2026-11-26T00:14:00.000Z",
              url: null,
            },
          ]
        : [],
    nextCursor: null,
  }));

  const actions = answer(ctx.host, WS_METHODS.pullRequestsRunAction, (input) =>
    edit(input, (pr) => {
      switch (input.action) {
        case "merge":
          return withState(pr, "merged", false);
        case "close":
          return withState(pr, "closed", pr.detail.isDraft);
        case "reopen":
          return withState(pr, "open", pr.detail.isDraft);
        case "ready":
          return withState(pr, pr.detail.state, false);
        case "draft":
          return withState(pr, pr.detail.state, true);
        default:
          return pr;
      }
    }),
  );
  answer(ctx.host, WS_METHODS.pullRequestsUpdate, (input) =>
    edit(input, (pr) => ({
      ...pr,
      entry: { ...pr.entry, ...(input.title ? { title: input.title } : {}) },
      detail: {
        ...pr.detail,
        ...(input.title ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
      },
    })),
  );
  const comments = answer(ctx.host, WS_METHODS.pullRequestsComment, (input) =>
    edit(input, (pr) =>
      withActivity(pr, {
        commentCount: pr.activity.commentCount + 1,
        comments: [
          ...pr.activity.comments,
          {
            id: nextId("c"),
            kind: "issue-comment",
            author: actor(VIEWER),
            body: input.body,
            createdAt: NOW,
            url: null,
            path: null,
            reviewState: null,
            canEdit: true,
          },
        ],
      }),
    ),
  );
  answer(ctx.host, WS_METHODS.pullRequestsUpdateComment, (input) =>
    edit(input, (pr) =>
      withActivity(pr, {
        comments: pr.activity.comments.map((comment) =>
          comment.id === input.commentId
            ? { ...comment, body: input.body, editedAt: NOW }
            : comment,
        ),
        reviewThreads: pr.activity.reviewThreads.map((thread) => ({
          ...thread,
          comments: thread.comments.map((comment) =>
            comment.id === input.commentId ? { ...comment, body: input.body } : comment,
          ),
        })),
      }),
    ),
  );
  const reviews = answer(ctx.host, WS_METHODS.pullRequestsSubmitReview, (input) =>
    edit(input, (pr) => {
      const id = nextId("rv");
      const decision =
        input.verdict === "approve"
          ? ("approved" as const)
          : input.verdict === "request-changes"
            ? ("changes-requested" as const)
            : pr.entry.reviewDecision;
      return {
        ...withActivity(pr, {
          commentCount: pr.activity.commentCount + 1,
          comments: [
            ...pr.activity.comments,
            {
              id,
              kind: "review",
              author: actor(VIEWER),
              body: input.body,
              createdAt: NOW,
              url: null,
              path: null,
              reviewState:
                input.verdict === "approve"
                  ? "APPROVED"
                  : input.verdict === "request-changes"
                    ? "CHANGES_REQUESTED"
                    : "COMMENTED",
            },
          ],
        }),
        entry: { ...pr.entry, ...(decision ? { reviewDecision: decision } : {}) },
      };
    }),
  );
  answer(ctx.host, WS_METHODS.pullRequestsReplyToThread, (input) =>
    edit(input, (pr) =>
      withActivity(pr, {
        reviewThreads: pr.activity.reviewThreads.map((thread) =>
          thread.id === input.threadId
            ? {
                ...thread,
                comments: [
                  ...thread.comments,
                  {
                    id: nextId("rtc"),
                    author: actor(VIEWER),
                    body: input.body,
                    createdAt: NOW,
                    url: null,
                  },
                ],
              }
            : thread,
        ),
      }),
    ),
  );
  answer(ctx.host, WS_METHODS.pullRequestsSetThreadResolution, (input) =>
    edit(input, (pr) =>
      withActivity(pr, {
        reviewThreads: pr.activity.reviewThreads.map((thread) =>
          thread.id === input.threadId ? { ...thread, isResolved: input.resolved } : thread,
        ),
      }),
    ),
  );
  answer(ctx.host, WS_METHODS.pullRequestsSetReaction, (input) =>
    edit(input, (pr) =>
      withActivity(
        pr,
        input.subjectId === undefined
          ? { reactions: toggleReaction(pr.activity.reactions, input.content, input.reacted) }
          : {
              comments: pr.activity.comments.map((comment) =>
                comment.id === input.subjectId
                  ? {
                      ...comment,
                      reactions: toggleReaction(comment.reactions, input.content, input.reacted),
                    }
                  : comment,
              ),
              reviewThreads: pr.activity.reviewThreads.map((thread) => ({
                ...thread,
                comments: thread.comments.map((comment) =>
                  comment.id === input.subjectId
                    ? {
                        ...comment,
                        reactions: toggleReaction(comment.reactions, input.content, input.reacted),
                      }
                    : comment,
                ),
              })),
            },
      ),
    ),
  );
  answer(ctx.host, WS_METHODS.pullRequestsLabelCandidates, (ref) =>
    read(ref, (pr) => ({
      candidates: memoryLabelCandidates.map((label) => ({
        ...label,
        isApplied: pr.detail.labels.some((applied) => applied.name === label.name),
      })),
      truncated: false,
    })),
  );
  answer(ctx.host, WS_METHODS.pullRequestsSetLabels, (input) =>
    edit(input, (pr) => {
      const names = new Set(input.labels);
      const kept = pr.detail.labels.filter((label) => !names.has(label.name));
      const labels = [
        ...kept,
        ...(input.applied ? memoryLabelCandidates.filter((label) => names.has(label.name)) : []),
      ];
      return { ...pr, entry: { ...pr.entry, labels }, detail: { ...pr.detail, labels } };
    }),
  );
  answer(ctx.host, WS_METHODS.pullRequestsStack, (ref) => {
    const stacked = [...hosted.values()].filter((pr) => pr.entry.stack !== undefined);
    if (!stacked.some((pr) => pr.entry.number === ref.number)) return Effect.succeed(null);
    const stack: PullRequestStack = {
      id: "stack-1",
      number: 7,
      url: `https://github.com/${ref.repository}/stacks/7`,
      base: "main",
      layers: stacked
        .toSorted((a, b) => (a.entry.stack?.position ?? 0) - (b.entry.stack?.position ?? 0))
        .map((pr) => ({
          number: pr.entry.number,
          title: pr.entry.title,
          isDraft: pr.entry.isDraft,
          headSha: pr.detail.headSha ?? `sha${pr.entry.number}`,
          headBranch: pr.entry.headBranch,
          state: pr.entry.state,
        })),
    };
    return Effect.succeed(stack);
  });

  // The review guide the host's agent writes on request; none until then.
  let guide: PullRequestReviewGuideResult = { guide: null, run: null, currentHeadSha: null };
  answer(ctx.host, WS_METHODS.pullRequestsReviewGuide, () => guide);
  answer(ctx.host, WS_METHODS.pullRequestsGenerateReviewGuide, (ref) =>
    read(ref, (pr) => {
      const headSha = pr.detail.headSha ?? "head";
      guide = { guide: memoryReviewGuide(headSha, NOW), run: null, currentHeadSha: headSha };
      return guide;
    }),
  );

  // A pasted or picked pull request, read and checked out as git resolves it.
  const resolved = (reference: string) => {
    const number = Number(reference.match(/(\d+)\/?$/)?.[1]);
    const entry = entries().find((candidate) => candidate.number === number);
    if (entry === undefined) ctx.miss(`the pull request ${reference} names`);
    return {
      number,
      title: entry?.title ?? reference,
      url: reference,
      baseBranch: entry?.baseBranch ?? "main",
      headBranch: entry?.headBranch ?? "feature",
      state: entry?.state ?? ("open" as const),
    };
  };
  answer(ctx.host, WS_METHODS.gitResolvePullRequest, ({ reference }) => ({
    pullRequest: resolved(reference),
  }));
  const checkouts = answer(ctx.host, WS_METHODS.gitPreparePullRequestThread, (input) => {
    const pullRequest = resolved(input.reference);
    return {
      pullRequest,
      branch: pullRequest.headBranch,
      worktreePath:
        input.mode === "worktree" ? `${input.cwd}/.t3/worktrees/pr-${pullRequest.number}` : null,
      isOnPullRequestHead: true,
    };
  });

  return {
    lists,
    summaries,
    actions,
    comments,
    reviews,
    checkouts,
    hosted,
    /** Lets the held activity reads answer. */
    releaseActivity: Deferred.succeed(activityHeld, undefined),
    /** Every list read from now on fails, as a host whose sign-in lapsed. */
    failLists: () => {
      listsFail = true;
    },
  };
};

export type FakePullRequests = ReturnType<typeof install>;

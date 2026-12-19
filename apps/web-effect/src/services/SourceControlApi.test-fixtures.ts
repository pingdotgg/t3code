import {
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type IssueCreateInput,
  type IssueDetail,
  type IssueListResult,
  type PullRequestActivity,
  type PullRequestDetail,
  PullRequestListEntry,
  type PullRequestReaction,
  type PullRequestReviewGuideResult,
  type PullRequestStack,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import {
  type SourceControlOperation,
  SourceControlRequestError,
  type PullRequestListAnswer,
  type IssueListAnswer,
  SourceControlApi,
  ownList,
} from "./SourceControlApi.ts";

// Memory fixtures: every memory environment holds this project, so two share its id.
const PROJECT_ID = ProjectId.make("proj-1");
const MEMORY_THREAD_ID = ThreadId.make("thread-1");
const GITHUB = SourceControlProviderKind.make("github");
const GITHUB_TRACKER = IssueTrackerKind.make("github");
const REPOSITORY = "pingdotgg/t3code";

const actor = (login: string) => ({ login, name: null, avatarUrl: null });

const memoryCapabilities: PullRequestDetail["capabilities"] = {
  diff: true,
  comment: true,
  actions: ["merge", "ready", "draft", "close", "reopen", "delete-branch", "update-branch"],
  mergeMethods: ["squash", "merge", "rebase"],
  deleteBranch: true,
  updateMethods: ["merge", "rebase"],
  search: true,
  reactions: true,
  viewedFiles: "host",
  review: {
    inlineComment: true,
    rangeComment: false,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true },
  edit: { changeRequest: true, comment: true },
  labels: true,
  stacks: true,
  stackActions: true,
  mentions: true,
  referenceSigils: ["#"],
};

function toggleReaction(
  reactions: ReadonlyArray<PullRequestReaction> | undefined,
  content: PullRequestReaction["content"],
  reacted: boolean,
): ReadonlyArray<PullRequestReaction> {
  const list = reactions ?? [];
  const existing = list.find((reaction) => reaction.content === content);
  if (reacted) {
    if (existing?.viewerHasReacted) return list;
    return existing
      ? list.map((r) =>
          r.content === content ? { ...r, count: r.count + 1, viewerHasReacted: true } : r,
        )
      : [...list, { content, count: 1, actors: [], viewerHasReacted: true }];
  }
  if (!existing?.viewerHasReacted) return list;
  return existing.count <= 1
    ? list.filter((r) => r.content !== content)
    : list.map((r) =>
        r.content === content ? { ...r, count: r.count - 1, viewerHasReacted: false } : r,
      );
}

const memoryPermissions: PullRequestDetail["viewerPermissions"] = {
  actions: ["merge", "ready", "draft", "close", "reopen", "delete-branch", "update-branch"],
  comment: true,
  resolve: true,
  verdicts: ["comment", "approve", "request-changes"],
  requestReviewers: true,
  labels: true,
  editChangeRequest: true,
  stackRebase: true,
};

interface MemoryPullRequest {
  readonly entry: PullRequestListEntry;
  readonly detail: PullRequestDetail;
  readonly activity: PullRequestActivity;
  readonly patch: string;
  readonly viewed: ReadonlyArray<string>;
}

const memoryPatch142 = [
  "diff --git a/apps/web-effect/src/main.ts b/apps/web-effect/src/main.ts",
  "--- a/apps/web-effect/src/main.ts",
  "+++ b/apps/web-effect/src/main.ts",
  "@@ -1,3 +1,4 @@",
  ' import { App } from "./components/App.ts";',
  '+import { AppServicesLive } from "./services/layers.ts";',
  " ",
  " start(App);",
  "diff --git a/apps/web-effect/src/routes.ts b/apps/web-effect/src/routes.ts",
  "--- a/apps/web-effect/src/routes.ts",
  "+++ b/apps/web-effect/src/routes.ts",
  "@@ -1,2 +1,2 @@",
  '-export const AppRoute = Route.make("/");',
  '+export const AppRoute = Route.union({ Home: Route.make("/") });',
  " ",
  "",
].join("\n");

function makeMemoryPullRequest(input: {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly headBranch: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly labels: ReadonlyArray<{ readonly name: string; readonly color: string }>;
  readonly checks: PullRequestDetail["checks"];
  readonly checksState: PullRequestListEntry["checksState"];
  readonly reviewDecision: PullRequestListEntry["reviewDecision"];
  readonly viewerReviewRequested: boolean;
  readonly updatedAt: string;
  readonly activity: PullRequestActivity;
  readonly patch: string;
  readonly stackPosition?: number;
}): MemoryPullRequest {
  const url = `https://github.com/${REPOSITORY}/pull/${input.number}`;
  const labels = input.labels.map((label) => ({ ...label, description: null }));
  return {
    entry: {
      provider: GITHUB,
      host: "github.com",
      projectId: PROJECT_ID,
      projectTitle: "codething-mvp",
      repository: REPOSITORY,
      number: input.number,
      title: input.title,
      url,
      author: actor(input.author),
      headBranch: input.headBranch,
      baseBranch: "main",
      state: input.state,
      isDraft: input.isDraft,
      mergeability: "mergeable",
      additions: input.additions,
      deletions: input.deletions,
      createdAt: "2026-11-20T00:00:00.000Z",
      updatedAt: input.updatedAt,
      viewerReviewRequested: input.viewerReviewRequested,
      labels,
      ...(input.stackPosition === undefined
        ? {}
        : { stack: { number: 7, position: input.stackPosition, size: 2, base: "main" } }),
      ...(input.reviewDecision ? { reviewDecision: input.reviewDecision } : {}),
      ...(input.checksState ? { checksState: input.checksState } : {}),
    },
    detail: {
      provider: GITHUB,
      capabilities: memoryCapabilities,
      viewerPermissions: memoryPermissions,
      projectId: PROJECT_ID,
      projectTitle: "codething-mvp",
      workspaceRoot: "/workspace/codething-mvp",
      repository: REPOSITORY,
      number: input.number,
      title: input.title,
      body: input.body,
      url,
      author: actor(input.author),
      state: input.state,
      isDraft: input.isDraft,
      mergeability: "mergeable",
      additions: input.additions,
      deletions: input.deletions,
      changedFiles: input.changedFiles,
      headBranch: input.headBranch,
      headSha: `deadbeef${input.number}`,
      baseBranch: "main",
      createdAt: "2026-11-20T00:00:00.000Z",
      updatedAt: input.updatedAt,
      mergedAt: input.state === "merged" ? input.updatedAt : null,
      closedAt: input.state === "open" ? null : input.updatedAt,
      reviewers: [actor("theo")],
      labels,
      checks: input.checks,
      mergeCapabilities: { merge: true, squash: true, rebase: true },
      viewer: "julius",
      baseComparison: "up-to-date",
    },
    activity: input.activity,
    patch: input.patch,
    viewed: [],
  };
}

const initialMemoryPullRequests = (): ReadonlyArray<MemoryPullRequest> => [
  makeMemoryPullRequest({
    number: 142,
    title: "feat(web-effect): port T3 Code web app to @effect/ui",
    body: "## Summary\n\nFull port of T3 Code to `@effect/ui` with `@pierre/words`, `@pierre/highlights`, and `@pierre/diffs`.",
    author: "julius",
    state: "open",
    isDraft: false,
    headBranch: "feat/effect-ui",
    additions: 1240,
    deletions: 84,
    changedFiles: 2,
    labels: [
      { name: "enhancement", color: "a2eeef" },
      { name: "effect-ui", color: "7057ff" },
    ],
    checks: [
      { name: "typecheck", status: "success", description: "0 errors", url: null },
      { name: "unit-tests", status: "success", description: "5 passed", url: null },
    ],
    checksState: "passing",
    reviewDecision: "approved",
    viewerReviewRequested: false,
    updatedAt: "2026-11-26T00:00:00.000Z",
    patch: memoryPatch142,
    stackPosition: 1,
    activity: {
      comments: [
        {
          id: "c-1",
          kind: "issue-comment",
          author: actor("theo"),
          body: "Looks super clean!",
          createdAt: "2026-11-26T00:10:00.000Z",
          url: null,
          path: null,
          reviewState: null,
          canEdit: false,
        },
      ],
      commentCount: 1,
      commentsTruncated: false,
      reviewThreads: [
        {
          id: "rt-1",
          path: "apps/web-effect/src/main.ts",
          line: 2,
          side: "right",
          isResolved: false,
          isOutdated: false,
          canResolve: true,
          commentCount: 2,
          nextCommentsCursor: "rt-1-page-2",
          comments: [
            {
              id: "rtc-1",
              author: actor("theo"),
              body: "Should this use the shared services layer?",
              createdAt: "2026-11-26T00:12:00.000Z",
              url: null,
            },
          ],
        },
      ],
      commits: [
        {
          oid: "a1b2c3d4e5f6",
          messageHeadline: "feat(web-effect): scaffold Effect UI app",
          committedDate: "2026-11-24T00:00:00.000Z",
          authors: [actor("julius")],
        },
        {
          oid: "f6e5d4c3b2a1",
          messageHeadline: "feat(web-effect): wire shared services layer",
          committedDate: "2026-11-25T00:00:00.000Z",
          authors: [actor("julius")],
        },
      ],
    },
  }),
  makeMemoryPullRequest({
    number: 138,
    title: "fix(server): retry flaky provider handshakes",
    body: "Retries the provider handshake twice before failing the session.",
    author: "theo",
    state: "open",
    isDraft: true,
    headBranch: "fix/provider-retry",
    additions: 42,
    deletions: 7,
    changedFiles: 1,
    labels: [{ name: "bug", color: "d73a4a" }],
    checks: [{ name: "unit-tests", status: "failure", description: "1 failed", url: null }],
    checksState: "failing",
    reviewDecision: "review-required",
    viewerReviewRequested: true,
    stackPosition: 2,
    updatedAt: "2026-11-25T00:00:00.000Z",
    patch: [
      "diff --git a/apps/server/src/provider.ts b/apps/server/src/provider.ts",
      "--- a/apps/server/src/provider.ts",
      "+++ b/apps/server/src/provider.ts",
      "@@ -1,1 +1,2 @@",
      " export const handshake = connect;",
      "+export const retries = 2;",
      "",
    ].join("\n"),
    activity: {
      comments: [],
      commentCount: 0,
      commentsTruncated: false,
      reviewThreads: [],
      commits: [
        {
          oid: "0badc0ffee00",
          messageHeadline: "fix(server): retry handshakes",
          committedDate: "2026-11-25T00:00:00.000Z",
        },
      ],
    },
  }),
];

const memoryIssueDetail = (
  entry: IssueListResult["entries"][number],
  comments: IssueDetail["comments"],
): IssueDetail => ({
  ...entry,
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: true,
    templates: true,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [
    { category: "open", name: "Open" },
    { category: "closed", name: "Closed", closeReason: "completed" },
    { category: "closed", name: "Closed as not planned", closeReason: "not planned" },
  ],
  viewer: "julius",
  body: "Codeblocks in `@pierre/words` should use `@pierre/diffs`'s shared `highlights` WASM tokenizer.",
  // A tracker that reports reactions lists them, empty or not.
  reactions: [],
  comments,
  commentsCursor: null,
  events: [
    {
      id: "ev-1",
      kind: "labeled",
      actor: actor("julius"),
      createdAt: "2026-11-25T12:00:00.000Z",
      detail: "markdown",
    },
  ],
  linkedPullRequests: [
    {
      repository: REPOSITORY,
      number: 142,
      title: "feat(web-effect): port T3 Code web app to @effect/ui",
      url: `https://github.com/${REPOSITORY}/pull/142`,
      state: "open",
      isDraft: false,
      closesIssue: true,
    },
  ],
});

interface MemoryIssue {
  readonly detail: IssueDetail;
}

const initialMemoryIssues = (): ReadonlyArray<MemoryIssue> => {
  const entry: IssueListResult["entries"][number] = {
    projectId: PROJECT_ID,
    projectTitle: "codething-mvp",
    tracker: GITHUB_TRACKER,
    host: "github.com",
    scope: REPOSITORY,
    key: "98",
    displayKey: "#98",
    title: "Add @pierre/highlights syntax highlighting to Effect UI markdown",
    url: `https://github.com/${REPOSITORY}/issues/98`,
    author: actor("julius"),
    state: { category: "open", name: "Open" },
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    closedAt: null,
    assignees: [actor("julius")],
    labels: [
      { name: "ui", color: "0e8a16", description: null },
      { name: "markdown", color: "1d76db", description: null },
    ],
    commentCount: 1,
  };
  return [
    {
      detail: memoryIssueDetail(entry, [
        {
          id: "ic-1",
          author: actor("julius"),
          body: "Wired up with `pierre-dark` and `pierre-light`!",
          createdAt: "2026-11-26T00:20:00.000Z",
          url: null,
          reactions: [],
        },
      ]),
    },
  ];
};

/** The memory host's one issue, #98, for a test that loads its detail directly. */
export const memoryIssue = (): IssueDetail => initialMemoryIssues()[0]!.detail;

const memoryLabelCandidates = [
  { name: "bug", color: "d73a4a", description: "Something is broken" },
  { name: "enhancement", color: "a2eeef", description: "New feature or request" },
  { name: "effect-ui", color: "7057ff", description: null },
  { name: "ui", color: "0e8a16", description: null },
  { name: "markdown", color: "1d76db", description: null },
  { name: "documentación", color: "0075ca", description: null },
];

const prMatches = (pr: MemoryPullRequest, ref: { readonly number: number }) =>
  pr.entry.number === ref.number;

const issueMatches = (issue: MemoryIssue, ref: { readonly key: string; readonly scope: string }) =>
  issue.detail.key === ref.key && issue.detail.scope === ref.scope;

/** One environment's memory host, its rows named with `environmentId`. */
export const makeMemory = (environmentId: EnvironmentId) =>
  Layer.effect(
    SourceControlApi,
    Effect.gen(function* () {
      const list = ownList(environmentId);
      const prsRef = yield* Ref.make(initialMemoryPullRequests());
      const issuesRef = yield* Ref.make(initialMemoryIssues());
      const counter = yield* Ref.make(0);
      const guideRef = yield* Ref.make<PullRequestReviewGuideResult>({
        guide: null,
        run: null,
        currentHeadSha: null,
      });
      const nextId = (prefix: string) =>
        Ref.updateAndGet(counter, (n) => n + 1).pipe(Effect.map((n) => `${prefix}-mem${n}`));

      const findPr = (ref: { readonly number: number }, operation: SourceControlOperation) =>
        Ref.get(prsRef).pipe(
          Effect.flatMap((prs) => {
            const found = prs.find((pr) => prMatches(pr, ref));
            return found
              ? Effect.succeed(found)
              : Effect.fail(
                  new SourceControlRequestError({
                    operation,
                    cause: new Error(`Pull request #${ref.number} not found`),
                  }),
                );
          }),
        );
      const editPr = (
        ref: { readonly number: number },
        f: (pr: MemoryPullRequest) => MemoryPullRequest,
      ) => Ref.update(prsRef, (prs) => prs.map((pr) => (prMatches(pr, ref) ? f(pr) : pr)));
      const findIssue = (ref: { readonly key: string; readonly scope: string }) =>
        Ref.get(issuesRef).pipe(
          Effect.flatMap((issues) => {
            const found = issues.find((issue) => issueMatches(issue, ref));
            return found
              ? Effect.succeed(found)
              : Effect.fail(
                  new SourceControlRequestError({
                    operation: "issueDetail",
                    cause: new Error(`Issue ${ref.key} not found`),
                  }),
                );
          }),
        );
      const editIssue = (
        ref: { readonly key: string; readonly scope: string },
        f: (detail: IssueDetail) => IssueDetail,
      ) =>
        Ref.update(issuesRef, (issues) =>
          issues.map((issue) => (issueMatches(issue, ref) ? { detail: f(issue.detail) } : issue)),
        );
      const setPrState = (
        pr: MemoryPullRequest,
        state: "open" | "closed" | "merged",
        isDraft: boolean,
      ): MemoryPullRequest => ({
        ...pr,
        entry: { ...pr.entry, state, isDraft },
        detail: { ...pr.detail, state, isDraft },
      });
      const setPrLabels = (pr: MemoryPullRequest, labels: PullRequestDetail["labels"]) => ({
        ...pr,
        entry: { ...pr.entry, labels },
        detail: { ...pr.detail, labels },
      });
      const now = "2026-11-27T00:00:00.000Z";

      return {
        listEnvironmentIds: () => Effect.succeed([environmentId]),
        retryPullRequestLists: Effect.void,
        listPullRequests: (input) =>
          Ref.get(prsRef).pipe(
            Effect.map((prs) => {
              const query = input.query?.toLowerCase() ?? "";
              const entries = prs
                .map((pr) => pr.entry)
                .filter((entry) => input.state === "all" || entry.state === input.state)
                .filter((entry) =>
                  input.involvement === "authored"
                    ? entry.author?.login === "julius"
                    : input.involvement === "reviewing"
                      ? entry.viewerReviewRequested
                      : true,
                )
                .filter(
                  (entry) =>
                    query.length === 0 ||
                    `#${entry.number} ${entry.title}`.toLowerCase().includes(query),
                );
              return {
                viewers: { "github.com": "julius" },
                providers: [
                  {
                    host: "github.com",
                    kind: GITHUB,
                    searchesOnHost: false,
                    projectCount: 1,
                    configured: true,
                    detail: null,
                  },
                ],
                entries: list.tag(entries),
                errors: [],
                truncated: false,
                nextCursors: {},
              } satisfies PullRequestListAnswer;
            }),
          ),
        pullRequestListStats: (input) =>
          Ref.get(prsRef).pipe(
            Effect.map((prs) => ({
              stats: list.tag(
                prs
                  .filter((pr) => input.refs.some((ref) => ref.number === pr.entry.number))
                  .map((pr) => ({
                    projectId: pr.entry.projectId,
                    repository: pr.entry.repository,
                    number: pr.entry.number,
                    additions: pr.entry.additions,
                    deletions: pr.entry.deletions,
                  })),
              ),
            })),
          ),
        pullRequestFilterOptions: () =>
          Ref.get(prsRef).pipe(
            Effect.map((prs) => ({
              labels: memoryLabelCandidates.map(({ name, color, description }) => ({
                name,
                color,
                description,
              })),
              authors: [
                ...new Map(
                  prs.flatMap((pr) =>
                    pr.entry.author ? [[pr.entry.author.login, pr.entry.author]] : [],
                  ),
                ).values(),
              ],
              references: prs.map((pr) => ({
                reference: `#${pr.entry.number}`,
                kind: "change-request" as const,
                number: pr.entry.number,
                title: pr.entry.title,
                state: pr.entry.state,
              })),
              truncated: false,
            })),
          ),
        pullRequestDetail: (ref) =>
          findPr(ref, "pullRequestDetail").pipe(Effect.map((pr) => pr.detail)),
        pullRequestActivity: (ref) =>
          findPr(ref, "pullRequestActivity").pipe(Effect.map((pr) => pr.activity)),
        pullRequestArtifacts: (input) =>
          findPr(input, "pullRequestArtifacts").pipe(Effect.as({ items: [], hasNextPage: false })),
        pullRequestDiff: (input) =>
          findPr(input, "pullRequestDiff").pipe(
            Effect.map((pr) => ({ patch: pr.patch, truncated: false, nextCursor: null })),
          ),
        pullRequestFilesViewed: (ref) =>
          findPr(ref, "pullRequestFilesViewed").pipe(
            Effect.map((pr) => ({
              files: pr.viewed.map((path) => ({ path, state: "viewed" as const })),
              truncated: false,
            })),
          ),
        pullRequestChangeBreakdown: (ref) =>
          findPr(ref, "pullRequestChangeBreakdown").pipe(
            Effect.map(({ detail }) => ({
              code: { additions: detail.additions, deletions: detail.deletions },
              tests: { additions: 0, deletions: 0 },
              mocks: { additions: 0, deletions: 0 },
              generated: { additions: 0, deletions: 0 },
              docs: { additions: 0, deletions: 0 },
            })),
          ),
        pullRequestPreview: (ref) =>
          findPr(ref, "pullRequestPreview").pipe(
            Effect.map(({ detail }) => ({
              projectId: ref.projectId,
              repository: detail.repository,
              number: detail.number,
              title: detail.title,
              url: detail.url,
              author: detail.author,
              state: detail.state,
              isDraft: detail.isDraft,
              createdAt: detail.createdAt,
            })),
          ),
        pullRequestDiffFileContents: (input) =>
          findPr(input, "pullRequestDiffFileContents").pipe(
            Effect.flatMap(() =>
              Effect.fail(
                new SourceControlRequestError({
                  operation: "pullRequestDiffFileContents",
                  cause: new Error("The memory host keeps patches only"),
                }),
              ),
            ),
          ),
        setPullRequestFilesViewed: (input) =>
          editPr(input, (pr) => {
            const viewed = new Set(pr.viewed);
            for (const file of input.files) {
              if (file.viewed) viewed.add(file.path);
              else viewed.delete(file.path);
            }
            return { ...pr, viewed: [...viewed] };
          }),
        pullRequestLinkedThreads: (ref) =>
          Effect.succeed({
            threads:
              ref.number === 142
                ? [
                    {
                      id: MEMORY_THREAD_ID,
                      projectId: PROJECT_ID,
                      title: "Try Effect UI",
                      archivedAt: null,
                    },
                  ]
                : [],
          }),
        pullRequestThreadComments: (input) =>
          Effect.succeed({
            comments:
              input.cursor === "rt-1-page-2"
                ? [
                    {
                      id: "rtc-older-1",
                      author: actor("julius"),
                      body: "It does, through AppServicesLive.",
                      createdAt: "2026-11-26T00:14:00.000Z",
                      url: null,
                    },
                  ]
                : [],
            nextCursor: null,
          }),
        runPullRequestAction: (input) =>
          editPr(input, (pr) => {
            switch (input.action) {
              case "merge":
                return setPrState(pr, "merged", false);
              case "close":
                return setPrState(pr, "closed", pr.detail.isDraft);
              case "reopen":
                return setPrState(pr, "open", pr.detail.isDraft);
              case "ready":
                return setPrState(pr, pr.detail.state, false);
              case "draft":
                return setPrState(pr, pr.detail.state, true);
              default:
                return pr;
            }
          }),
        updatePullRequest: (input) =>
          editPr(input, (pr) => ({
            ...pr,
            entry: { ...pr.entry, ...(input.title ? { title: input.title } : {}) },
            detail: {
              ...pr.detail,
              ...(input.title ? { title: input.title } : {}),
              ...(input.body !== undefined ? { body: input.body } : {}),
            },
          })),
        commentOnPullRequest: (input) =>
          nextId("c").pipe(
            Effect.flatMap((id) =>
              editPr(input, (pr) => ({
                ...pr,
                activity: {
                  ...pr.activity,
                  commentCount: pr.activity.commentCount + 1,
                  comments: [
                    ...pr.activity.comments,
                    {
                      id,
                      kind: "issue-comment",
                      author: actor("julius"),
                      body: input.body,
                      createdAt: now,
                      url: null,
                      path: null,
                      reviewState: null,
                      canEdit: true,
                    },
                  ],
                },
              })),
            ),
          ),
        updatePullRequestComment: (input) =>
          editPr(input, (pr) => ({
            ...pr,
            activity: {
              ...pr.activity,
              comments: pr.activity.comments.map((comment) =>
                comment.id === input.commentId
                  ? { ...comment, body: input.body, editedAt: now }
                  : comment,
              ),
            },
          })),
        submitPullRequestReview: (input) =>
          nextId("rv").pipe(
            Effect.flatMap((id) =>
              editPr(input, (pr) => {
                const reviewState =
                  input.verdict === "approve"
                    ? "APPROVED"
                    : input.verdict === "request-changes"
                      ? "CHANGES_REQUESTED"
                      : "COMMENTED";
                const threads = input.comments.map((draft, index) => ({
                  id: `${id}-t${index}`,
                  path: draft.path,
                  line:
                    draft.position.kind === "deleted"
                      ? draft.position.oldLine
                      : draft.position.newLine,
                  side: draft.position.kind === "deleted" ? ("left" as const) : ("right" as const),
                  isResolved: false,
                  isOutdated: false,
                  canResolve: true,
                  comments: [
                    {
                      id: `${id}-c${index}`,
                      author: actor("julius"),
                      body: draft.body,
                      createdAt: now,
                      url: null,
                    },
                  ],
                }));
                const decision =
                  input.verdict === "approve"
                    ? ("approved" as const)
                    : input.verdict === "request-changes"
                      ? ("changes-requested" as const)
                      : pr.entry.reviewDecision;
                return {
                  ...pr,
                  entry: { ...pr.entry, ...(decision ? { reviewDecision: decision } : {}) },
                  activity: {
                    ...pr.activity,
                    commentCount: pr.activity.commentCount + 1,
                    comments: [
                      ...pr.activity.comments,
                      {
                        id,
                        kind: "review",
                        author: actor("julius"),
                        body: input.body,
                        createdAt: now,
                        url: null,
                        path: null,
                        reviewState,
                      },
                    ],
                    reviewThreads: [...pr.activity.reviewThreads, ...threads],
                  },
                };
              }),
            ),
          ),
        replyToPullRequestThread: (input) =>
          nextId("rtc").pipe(
            Effect.flatMap((id) =>
              editPr(input, (pr) => ({
                ...pr,
                activity: {
                  ...pr.activity,
                  reviewThreads: pr.activity.reviewThreads.map((thread) =>
                    thread.id === input.threadId
                      ? {
                          ...thread,
                          comments: [
                            ...thread.comments,
                            {
                              id,
                              author: actor("julius"),
                              body: input.body,
                              createdAt: now,
                              url: null,
                            },
                          ],
                        }
                      : thread,
                  ),
                },
              })),
            ),
          ),
        setPullRequestThreadResolution: (input) =>
          editPr(input, (pr) => ({
            ...pr,
            activity: {
              ...pr.activity,
              reviewThreads: pr.activity.reviewThreads.map((thread) =>
                thread.id === input.threadId ? { ...thread, isResolved: input.resolved } : thread,
              ),
            },
          })),
        setPullRequestReaction: (input) =>
          editPr(input, (pr) => ({
            ...pr,
            activity:
              input.subjectId === undefined
                ? {
                    ...pr.activity,
                    reactions: toggleReaction(pr.activity.reactions, input.content, input.reacted),
                  }
                : {
                    ...pr.activity,
                    comments: pr.activity.comments.map((comment) =>
                      comment.id === input.subjectId
                        ? {
                            ...comment,
                            reactions: toggleReaction(
                              comment.reactions,
                              input.content,
                              input.reacted,
                            ),
                          }
                        : comment,
                    ),
                  },
          })),
        pullRequestReviewerCandidates: (input) =>
          findPr(input, "pullRequestReviewerCandidates").pipe(
            Effect.map((pr) => ({
              candidates: ["theo", "maria", "julius"].map((login) => ({
                ...actor(login),
                id: login,
                kind: "user" as const,
                isRequested: pr.detail.reviewers.some((reviewer) => reviewer.login === login),
              })),
              truncated: false,
            })),
          ),
        requestPullRequestReviewers: (input) =>
          editPr(input, (pr) => {
            const ids = new Set(input.reviewers.map((reviewer) => reviewer.id));
            const kept = pr.detail.reviewers.filter((reviewer) => !ids.has(reviewer.login));
            return {
              ...pr,
              detail: {
                ...pr.detail,
                reviewers: input.requested ? [...kept, ...[...ids].map(actor)] : kept,
              },
            };
          }),
        pullRequestLabelCandidates: (ref) =>
          findPr(ref, "pullRequestLabelCandidates").pipe(
            Effect.map((pr) => ({
              candidates: memoryLabelCandidates.map((label) => ({
                ...label,
                isApplied: pr.detail.labels.some((applied) => applied.name === label.name),
              })),
              truncated: false,
            })),
          ),
        setPullRequestLabels: (input) =>
          editPr(input, (pr) => {
            const names = new Set(input.labels);
            const kept = pr.detail.labels.filter((label) => !names.has(label.name));
            const added = input.applied
              ? memoryLabelCandidates.filter((label) => names.has(label.name))
              : [];
            return setPrLabels(pr, [...kept, ...added]);
          }),
        invalidatePullRequests: () => Effect.void,

        listIssues: (input) =>
          Ref.get(issuesRef).pipe(
            Effect.map((issues) => {
              const query = input.query?.toLowerCase() ?? "";
              const entries = issues
                .map(({ detail }) => {
                  const {
                    writable: _writable,
                    capabilities: _capabilities,
                    viewerPermissions: _viewerPermissions,
                    states: _states,
                    viewer: _viewer,
                    body: _body,
                    reactions: _reactions,
                    comments: _comments,
                    commentsCursor: _commentsCursor,
                    events: _events,
                    linkedPullRequests: _linkedPullRequests,
                    ...entry
                  } = detail;
                  return entry;
                })
                .filter((entry) => input.state === "all" || entry.state.category === input.state)
                .filter(
                  (entry) =>
                    query.length === 0 ||
                    `${entry.displayKey} ${entry.title}`.toLowerCase().includes(query),
                )
                .filter(
                  (entry) =>
                    input.labels === undefined ||
                    input.labels.every((name) => entry.labels.some((label) => label.name === name)),
                )
                .filter(
                  (entry) =>
                    input.assignee === undefined ||
                    entry.assignees.some((assignee) => assignee.login === input.assignee),
                )
                .filter(
                  (entry) =>
                    input.involvement === undefined ||
                    input.involvement === "all" ||
                    (input.involvement === "authored" && entry.author?.login === "julius") ||
                    (input.involvement === "assigned" &&
                      entry.assignees.some((assignee) => assignee.login === "julius")),
                );
              return {
                viewers: { "github.com": "julius" },
                trackers: [
                  {
                    tracker: GITHUB_TRACKER,
                    host: "github.com",
                    projectCount: 1,
                    capabilities: issues[0]?.detail.capabilities ?? null,
                    configured: true,
                    detail: null,
                  },
                ],
                entries: list.tag(entries),
                errors: [],
                nextCursors: {},
                scopes: list.tag([
                  {
                    projectId: PROJECT_ID,
                    tracker: GITHUB_TRACKER,
                    host: "github.com",
                    scope: REPOSITORY,
                  },
                ]),
              } satisfies IssueListAnswer;
            }),
          ),
        issueDetail: (ref) => findIssue(ref).pipe(Effect.map((issue) => issue.detail)),
        issueSummaries: (input) =>
          Ref.get(issuesRef).pipe(
            Effect.map((issues) =>
              issues.flatMap(({ detail }) =>
                detail.tracker === input.tracker &&
                detail.scope === input.scope &&
                input.keys.includes(detail.key)
                  ? [detail]
                  : [],
              ),
            ),
          ),
        issueComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        issueTrackers: () => Effect.succeed({ trackers: [], bindings: {} }),
        issueTemplates: () =>
          Effect.succeed({
            templates: [
              {
                key: "bug",
                name: "Bug report",
                about: "Something is not working",
                title: "bug: ",
                body: "## What happened\n\n## Expected\n",
                labels: ["bug"],
                assignees: [],
              },
            ],
            blankIssuesEnabled: true,
          }),
        issueCandidates: () =>
          Effect.succeed({
            labels: memoryLabelCandidates,
            assignees: ["julius", "theo", "maria"].map((login) => ({ ...actor(login), id: login })),
            truncated: false,
          }),
        createIssue: Effect.fn("SourceControlApiMemory.createIssue")(function* (
          input: IssueCreateInput,
        ) {
          const issues = yield* Ref.get(issuesRef);
          const key = String(99 + issues.length);
          const url = `https://github.com/${input.scope}/issues/${key}`;
          const entry: IssueListResult["entries"][number] = {
            projectId: input.projectId,
            projectTitle: "codething-mvp",
            tracker: input.tracker,
            host: input.host ?? "github.com",
            scope: input.scope,
            key,
            displayKey: `#${key}`,
            title: input.title.trim(),
            url,
            author: actor("julius"),
            state: { category: "open", name: "Open" },
            createdAt: now,
            updatedAt: now,
            closedAt: null,
            assignees: input.assignees.map(actor),
            labels: memoryLabelCandidates.filter((label) => input.labels.includes(label.name)),
            commentCount: 0,
          };
          yield* Ref.set(issuesRef, [
            {
              detail: {
                ...memoryIssueDetail(entry, []),
                body: input.body,
                events: [],
                linkedPullRequests: [],
              },
            },
            ...issues,
          ]);
          return { key, displayKey: `#${key}`, url };
        }),
        commentOnIssue: (input) =>
          nextId("ic").pipe(
            Effect.flatMap((id) =>
              editIssue(input, (detail) => ({
                ...detail,
                commentCount: detail.commentCount + 1,
                comments: [
                  ...detail.comments,
                  {
                    id,
                    author: actor("julius"),
                    body: input.body,
                    createdAt: now,
                    url: null,
                    reactions: [],
                  },
                ],
              })),
            ),
          ),
        updateIssue: (input) =>
          editIssue(input, (detail) => ({
            ...detail,
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.body !== undefined ? { body: input.body } : {}),
            ...(input.labels !== undefined
              ? {
                  labels: memoryLabelCandidates
                    .filter((label) => input.labels?.includes(label.name))
                    .map(({ name, color }) => ({ name, color, description: null })),
                }
              : {}),
            ...(input.assignees !== undefined ? { assignees: input.assignees.map(actor) } : {}),
          })),
        setIssueState: (input) =>
          editIssue(input, (detail) => {
            const state = detail.states.find((candidate) => candidate.name === input.state);
            return state
              ? { ...detail, state, closedAt: state.category === "closed" ? now : null }
              : detail;
          }),
        reactToIssue: (input) =>
          editIssue(input, (detail) =>
            input.subjectId === undefined
              ? {
                  ...detail,
                  reactions: toggleReaction(detail.reactions, input.content, input.reacted),
                }
              : {
                  ...detail,
                  comments: detail.comments.map((comment) =>
                    comment.id === input.subjectId
                      ? {
                          ...comment,
                          reactions: toggleReaction(
                            comment.reactions,
                            input.content,
                            input.reacted,
                          ),
                        }
                      : comment,
                  ),
                },
          ),
        issueLinkedThreads: () => Effect.succeed({ threads: [] }),
        linkIssueToThread: () => Effect.void,
        pullRequestStack: (ref) =>
          Ref.get(prsRef).pipe(
            Effect.map((prs) => {
              const stacked = prs.filter((pr) => pr.entry.stack !== undefined);
              if (!stacked.some((pr) => pr.entry.number === ref.number)) return null;
              return {
                id: "stack-1",
                number: 7,
                url: `https://github.com/${REPOSITORY}/stacks/7`,
                base: "main",
                layers: stacked
                  .toSorted(
                    (a, b) => (a.entry.stack?.position ?? 0) - (b.entry.stack?.position ?? 0),
                  )
                  .map((pr) => ({
                    number: pr.entry.number,
                    title: pr.entry.title,
                    isDraft: pr.entry.isDraft,
                    headSha: pr.detail.headSha ?? `sha${pr.entry.number}`,
                    headBranch: pr.entry.headBranch,
                    state: pr.entry.state,
                  })),
              } satisfies PullRequestStack;
            }),
          ),
        pullRequestReviewGuide: () => Ref.get(guideRef),
        reviewGuidesEnabled: () => Effect.succeed(true),
        generatePullRequestReviewGuide: (ref) =>
          findPr(ref, "generatePullRequestReviewGuide").pipe(
            Effect.flatMap((pr) =>
              Ref.updateAndGet(guideRef, () => ({
                currentHeadSha: pr.detail.headSha ?? null,
                run: null,
                guide: {
                  headSha: pr.detail.headSha ?? "head",
                  generatedAt: now,
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("devReplay"),
                    model: "showcase",
                  },
                  stops: [
                    {
                      title: "Wire the shared services layer",
                      summary: "The entry point now provides every area service from one layer.",
                      attention: { kind: "contract", note: "Every service shares one connection." },
                      excerpts: [
                        {
                          path: "apps/web-effect/src/main.ts",
                          side: "new",
                          start: 1,
                          end: 2,
                          caption: "The new import",
                        },
                      ],
                      files: [{ path: "apps/web-effect/src/main.ts" }],
                      notes: [],
                      questions: ["Should the layer be lazy?"],
                    },
                  ],
                },
              })),
            ),
          ),
        resolvePullRequest: (input) =>
          Effect.succeed({
            pullRequest: {
              number: 142,
              title: "feat(web-effect): port T3 Code web app to @effect/ui",
              url: input.reference,
              baseBranch: "main",
              headBranch: "feat/effect-ui",
              state: "open",
            },
          }),
        preparePullRequestCheckout: (input) =>
          Effect.succeed({
            pullRequest: {
              number: 142,
              title: "feat(web-effect): port T3 Code web app to @effect/ui",
              url: input.reference,
              baseBranch: "main",
              headBranch: "feat/effect-ui",
              state: "open",
            },
            branch: "feat/effect-ui",
            worktreePath: `${input.cwd}/.t3/worktrees/pr-142`,
            isOnPullRequestHead: true,
          }),
        runStackedAction: () => Effect.void,
        linkPullRequestToThread: () => Effect.void,
        pullRequestRefreshes: Stream.never,
        pullRequestRefreshesFor: () => Stream.never,
      } satisfies SourceControlApi["Service"];
    }),
  );

export const layerMemory = makeMemory(memoryEnvironmentId);

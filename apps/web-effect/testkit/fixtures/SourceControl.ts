import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueDetail, type IssueListResult } from "@t3tools/contracts/issue";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestReaction,
} from "@t3tools/contracts/pullRequest";

// A GitHub repository's two stacked pull requests (the bottom layer open, the top a draft) and an
// issue, as the host reports them, shared by the fake server and the memory SourceControlApi.

export const PROJECT_ID = ProjectId.make("proj-1");
export const MEMORY_THREAD_ID = ThreadId.make("thread-1");
export const GITHUB = SourceControlProviderKind.make("github");
export const GITHUB_TRACKER = IssueTrackerKind.make("github");
export const REPOSITORY = "pingdotgg/t3code";

export const actor = (login: string) => ({ login, name: null, avatarUrl: null });

export const memoryCapabilities: PullRequestDetail["capabilities"] = {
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

export function toggleReaction(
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

export const memoryPermissions: PullRequestDetail["viewerPermissions"] = {
  actions: ["merge", "ready", "draft", "close", "reopen", "delete-branch", "update-branch"],
  comment: true,
  resolve: true,
  verdicts: ["comment", "approve", "request-changes"],
  requestReviewers: true,
  labels: true,
  editChangeRequest: true,
  stackRebase: true,
};

export interface MemoryPullRequest {
  readonly entry: PullRequestListEntry;
  readonly detail: PullRequestDetail;
  readonly activity: PullRequestActivity;
  readonly patch: string;
  readonly viewed: ReadonlyArray<string>;
}

export const memoryPatch142 = [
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

export function makeMemoryPullRequest(input: {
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

export const initialMemoryPullRequests = (): ReadonlyArray<MemoryPullRequest> => [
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

export const memoryIssueDetail = (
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

export interface MemoryIssue {
  readonly detail: IssueDetail;
}

export const initialMemoryIssues = (): ReadonlyArray<MemoryIssue> => {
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

export const memoryLabelCandidates = [
  { name: "bug", color: "d73a4a", description: "Something is broken" },
  { name: "enhancement", color: "a2eeef", description: "New feature or request" },
  { name: "effect-ui", color: "7057ff", description: null },
  { name: "ui", color: "0e8a16", description: null },
  { name: "markdown", color: "1d76db", description: null },
  { name: "documentación", color: "0075ca", description: null },
];

/** The review guide the host's agent writes for the stack's bottom layer: one stop. */
export const memoryReviewGuide = (
  headSha: string,
  generatedAt: string,
): PullRequestReviewGuide => ({
  headSha,
  generatedAt,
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
});

const LOCAL = EnvironmentId.make("local");
const onLocal = <A>(rows: ReadonlyArray<A>) =>
  rows.map((row) => ({ ...row, environmentId: LOCAL }));

/** The page's pull request list as its machine answers it, for a test of what the list does with it. */
export const pullRequestListAnswer = (
  input: { readonly state: "open" | "closed" | "merged" | "all"; readonly involvement?: string } = {
    state: "open",
  },
) => {
  const entries = initialMemoryPullRequests()
    .map((pr) => pr.entry)
    .filter((entry) => input.state === "all" || entry.state === input.state)
    .filter((entry) =>
      input.involvement === "authored"
        ? entry.author?.login === "julius"
        : input.involvement === "reviewing"
          ? entry.viewerReviewRequested
          : true,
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
    entries: onLocal(entries),
    errors: [],
    truncated: false,
    nextCursors: {},
  };
};

/** The page's issue list as its machine answers it. */
export const issueListAnswer = (state: "open" | "closed" | "all" = "open") => {
  const issues = initialMemoryIssues();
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
    .filter((entry) => state === "all" || entry.state.category === state);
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
    entries: onLocal(entries),
    errors: [],
    nextCursors: {},
    scopes: onLocal([
      { projectId: PROJECT_ID, tracker: GITHUB_TRACKER, host: "github.com", scope: REPOSITORY },
    ]),
  };
};

/** A hosted pull request by number, as `initialMemoryPullRequests` holds it. */
export const hostedPullRequest = (number: number) => {
  const pr = initialMemoryPullRequests().find((entry) => entry.entry.number === number);
  if (pr === undefined) throw new Error(`no hosted pull request #${number}`);
  return pr;
};

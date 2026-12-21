import {
  type PullRequestActivity,
  PullRequestDetail,
  PullRequestListEntry,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const CREATED_AT = "2026-01-01T00:00:00.000Z";

const decodePullRequest = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestListEntry));
const decodeDetail = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestDetail));

/** A pull request as the list carries it; `overrides` replace fields. */
export const pullRequest = (
  overrides: Partial<typeof PullRequestListEntry.Encoded> & { readonly number: number },
) =>
  decodePullRequest({
    provider: "github",
    host: "github.com",
    projectId: "proj-1",
    projectTitle: "codething-mvp",
    repository: "pingdotgg/t3code",
    title: "Pull request",
    url: `https://github.com/pingdotgg/t3code/pull/${overrides.number}`,
    author: { login: "julius", name: null, avatarUrl: null },
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    viewerReviewRequested: false,
    labels: [],
    ...overrides,
  });

export const PULL_REQUESTS = [
  pullRequest({
    number: 142,
    title: "feat(web-effect): port T3 Code web app to @effect/ui",
    headBranch: "feat/effect-ui",
  }),
];

/** Everything a GitHub pull request offers a viewer who may do anything with it. */
const CAPABILITIES = {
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
} satisfies (typeof PullRequestDetail.Encoded)["capabilities"];

const PERMISSIONS = {
  actions: ["merge", "ready", "draft", "close", "reopen", "delete-branch", "update-branch"],
  comment: true,
  resolve: true,
  verdicts: ["comment", "approve", "request-changes"],
  requestReviewers: true,
  labels: true,
  editChangeRequest: true,
  stackRebase: true,
} satisfies (typeof PullRequestDetail.Encoded)["viewerPermissions"];

/** The detail page's pull request for a list entry; `overrides` replace fields. */
export const pullRequestDetail = (
  entry: PullRequestListEntry,
  overrides: Partial<typeof PullRequestDetail.Encoded> = {},
) =>
  decodeDetail({
    provider: entry.provider,
    capabilities: CAPABILITIES,
    viewerPermissions: PERMISSIONS,
    projectId: entry.projectId,
    projectTitle: entry.projectTitle,
    workspaceRoot: "/workspace/codething-mvp",
    repository: entry.repository,
    number: entry.number,
    title: entry.title,
    body: "",
    url: entry.url,
    author: entry.author,
    state: entry.state,
    isDraft: entry.isDraft,
    mergeability: entry.mergeability,
    additions: entry.additions,
    deletions: entry.deletions,
    changedFiles: 0,
    headBranch: entry.headBranch,
    headSha: `deadbeef${entry.number}`,
    baseBranch: entry.baseBranch,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: entry.labels,
    checks: [],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    viewer: "julius",
    baseComparison: "up-to-date",
    ...overrides,
  });

/** A pull request with no conversation yet. */
export const QUIET_ACTIVITY: PullRequestActivity = {
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
};

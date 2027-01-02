import { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import * as Schema from "effect/Schema";

const CREATED_AT = "2026-01-01T00:00:00.000Z";

const decodePullRequest = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestListEntry));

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

import {
  ProjectId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  SourceControlProviderKind,
  type PullRequestDetail,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { mSource } from "gt-react-native";
import { expect, it } from "vite-plus/test";

import { summarizeComposerPullRequestDetails } from "./composer-pull-request-details";
import { formatEnvironmentQueryError } from "./query";

const PROJECT_ID = ProjectId.make("project-1");
const GITHUB = SourceControlProviderKind.make("github");

function detail(host: string, repository: string, number: number): PullRequestDetail {
  return {
    provider: GITHUB,
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: true,
      review: { inlineComment: true, reply: true, resolve: true, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    projectId: PROJECT_ID,
    projectTitle: "Workspace",
    workspaceRoot: `/workspace/${host}/${repository}`,
    repository,
    number,
    title: `PR ${number} on ${host}`,
    body: "",
    url: `https://${host}/${repository}/pull/${number}`,
    author: null,
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: `feat/${number}`,
    baseBranch: "main",
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [],
    mergeCapabilities: { merge: false, squash: false, rebase: false },
    viewerPermissions: {
      actions: [],
      comment: false,
      resolve: false,
      verdicts: [],
      requestReviewers: false,
    },
  };
}

it("surfaces exact-lookup auth/transport errors while preserving matches from other repos and ignoring not-found", () => {
  const authFailure = summarizeComposerPullRequestDetails([
    AsyncResult.failure(
      Cause.fail(new PullRequestUnavailableError({ reason: "cli-unauthenticated" })),
    ),
    AsyncResult.success(detail("gitlab.com", "acme/api", 25)),
  ]);
  expect(authFailure.failureCause).not.toBeNull();
  expect(formatEnvironmentQueryError(authFailure.failureCause!, mSource)).toBe(
    "This host has no working credentials.",
  );
  expect(authFailure.details.map((entry) => entry.url)).toEqual([
    "https://gitlab.com/acme/api/pull/25",
  ]);

  const notFoundOnly = summarizeComposerPullRequestDetails([
    AsyncResult.failure(
      Cause.fail(
        new PullRequestOperationError({
          operation: "detail",
          detail: "Pull request not found.",
          reason: "not-found",
        }),
      ),
    ),
    AsyncResult.success(detail("gitlab.com", "acme/api", 25)),
  ]);
  expect(notFoundOnly.failureCause).toBeNull();
  expect(notFoundOnly.details.map((entry) => entry.url)).toEqual([
    "https://gitlab.com/acme/api/pull/25",
  ]);
});

it("surfaces exact-lookup transport errors when root-repository listing succeeds", () => {
  const transportFailure = summarizeComposerPullRequestDetails([
    AsyncResult.failure(Cause.fail(new Error("transport disconnected"))),
  ]);
  expect(formatEnvironmentQueryError(transportFailure.failureCause!, mSource)).toBe(
    "transport disconnected",
  );
  expect(transportFailure.details).toEqual([]);
});

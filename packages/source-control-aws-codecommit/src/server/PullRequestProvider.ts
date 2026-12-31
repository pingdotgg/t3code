import {
  PullRequestProviderError,
  type PullRequestProviderApi,
  type ProviderRepositoryRef,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import { KIND, regionOf, definition, repositoryName } from "../shared/definition.ts";
import { isCodeCommitCliError, CodeCommitCli } from "./CodeCommitCli.ts";
import { invalid, makePulls } from "./pullRequests.ts";

const permissions = {
  actions: [...definition.changeRequestActions],
  comment: false,
  resolve: false,
  verdicts: [],
  requestReviewers: false,
};
const fail = (operation: string) => (cause: unknown) => {
  const error = isCodeCommitCliError(cause) ? cause : null;
  return new PullRequestProviderError({
    provider: KIND,
    operation,
    reason:
      error?.reason === "authentication"
        ? "unauthenticated"
        : error?.reason === "missing-cli"
          ? "missing-tool"
          : error?.reason === "rate-limited"
            ? "rate-limited"
            : (error?.reason ?? "failed"),
    cause,
    detail: error?.detail ?? "CodeCommit operation failed.",
  });
};
const unsupported = (operation: string) =>
  Effect.fail(
    new PullRequestProviderError({
      provider: KIND,
      operation,
      reason: "failed",
      detail: "This operation is unavailable for CodeCommit.",
    }),
  );
const targetOf = Effect.fn("CodeCommit.pullTarget")(function* (input: ProviderRepositoryRef) {
  const region = regionOf(input.host);
  const repository = repositoryName(input.repository);
  if (!region || !repository) return yield* invalid(input.cwd, "Invalid CodeCommit repository.");
  return { region, cwd: input.cwd, repository };
});
export const make = Effect.gen(function* () {
  const cli = yield* CodeCommitCli;
  const pulls = yield* makePulls;
  const api: PullRequestProviderApi = {
    kind: KIND,
    repositoryKey: ({ canonicalKey }) => canonicalKey,
    capabilities: {
      diff: false,
      comment: false,
      actions: permissions.actions,
      mergeMethods: ["merge", "squash", "fast-forward"],
      search: false,
      reactions: false,
      mentions: false,
      referenceSigils: [],
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false, searchCandidates: false },
    },
    getViewer: Effect.fn("CodeCommit.getViewer")(
      function* (input) {
        const raw = yield* cli.run({
          cwd: input.cwd,
          ...(input.host ? { region: regionOf(input.host) ?? "" } : {}),
          service: "sts",
          operation: "getViewer",
          args: ["get-caller-identity"],
        });
        if (typeof raw.Arn !== "string") return yield* invalid(input.cwd, "Missing AWS identity.");
        return raw.Arn;
      },
      Effect.mapError(fail("getViewer")),
    ),
    listChangeRequests: Effect.fn("CodeCommit.listPulls")(
      function* (input) {
        if (input.involvement === "reviewing")
          return { items: [], continues: false, truncated: false };
        const target = yield* targetOf(input);
        const limit = Math.min(input.limit, 20);
        const page = yield* pulls.list(
          target,
          input.state,
          limit,
          input.cursor?.resumeAfter?.replace(/^cc:/u, ""),
        );
        const items = page.items.filter(
          (p) =>
            input.involvement === "all" ||
            (input.involvement === "authored" && p.authorArn === input.viewer),
        );
        return {
          items: items.map(({ authorArn: _, ...item }) => item),
          truncated: !!page.next,
          continues: !!page.next,
          ...(page.next ? { resumeAfter: "cc:" + page.next, thinned: items.length < limit } : {}),
        };
      },
      Effect.mapError(fail("listChangeRequests")),
    ),
    getChangeRequest: Effect.fn("CodeCommit.getPull")(
      function* (input) {
        const { authorArn: _, ...pull } = yield* pulls.read(
          yield* targetOf(input),
          String(input.number),
        );
        return {
          ...pull,
          changedFiles: 0,
          reviewers: [],
          checks: [],
          mergeCapabilities: { merge: true, squash: true, rebase: false, "fast-forward": true },
          viewerPermissions: permissions,
        };
      },
      Effect.mapError(fail("getChangeRequest")),
    ),
    getViewerPermissions: () => Effect.succeed(permissions),
    getChangeRequestActivity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: true,
        reviewThreads: [],
        commits: [],
      }),
    runAction: Effect.fn("CodeCommit.runAction")(
      function* (input) {
        const target = yield* targetOf(input);
        const id = String(input.number);
        const pull = yield* pulls.read(target, id);
        if (
          pull.state !== "open" ||
          (input.expectedHeadSha && pull.headSha !== input.expectedHeadSha)
        )
          return yield* invalid(input.cwd, "Pull request changed. Refresh before retrying.");
        if (input.action === "close") {
          yield* cli.run({
            ...target,
            operation: "close",
            args: [
              "update-pull-request-status",
              "--pull-request-id",
              id,
              "--pull-request-status",
              "CLOSED",
            ],
          });
          return;
        }
        if (input.action !== "merge" || input.mergeMethod === "rebase")
          return yield* invalid(input.cwd, "Unsupported CodeCommit action.");
        const method =
          !input.mergeMethod || input.mergeMethod === "merge" ? "three-way" : input.mergeMethod;
        yield* cli.run({
          ...target,
          operation: "merge",
          args: [
            "merge-pull-request-by-" + method,
            "--pull-request-id",
            id,
            "--repository-name",
            target.repository,
            ...(method === "fast-forward" ? [] : ["--conflict-detail-level", "LINE_LEVEL"]),
            "--source-commit-id",
            pull.headSha,
          ],
        });
      },
      Effect.mapError(fail("runAction")),
    ),
    getDiff: () => unsupported("getDiff"),
    comment: () => unsupported("comment"),
    submitReview: () => unsupported("submitReview"),
    listReviewerCandidates: () => unsupported("listReviewerCandidates"),
    setReviewerRequest: () => unsupported("setReviewerRequest"),
    replyToThread: () => unsupported("replyToThread"),
    setReaction: () => unsupported("setReaction"),
    setThreadResolution: () => unsupported("setThreadResolution"),
  };
  return api;
});

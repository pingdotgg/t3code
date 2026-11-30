import { SourceControlProviderKind } from "./sourceControl.ts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { ProjectId } from "./baseSchemas.ts";
import {
  type PullRequestDetail,
  PullRequestDiffInput,
  PullRequestDiffResult,
  PullRequestListResult,
  PullRequestOperationError,
  PullRequestReviewThread,
  PullRequestSubmitReviewInput,
  resolvePullRequestAuthorFilter,
} from "./pullRequest.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

// Clients decode the detail inside the RPC's Exit, as the JSON serialization does.
const decodeDetailExit = Schema.decodeUnknownSync(
  Schema.toCodecJson(Rpc.exitSchema(WsRpcGroup.requests.get(WS_METHODS.pullRequestsDetail)!)),
);
const decodeDetail = (value: unknown): PullRequestDetail => {
  const exit = decodeDetailExit({ _tag: "Success", value });
  if (!Exit.isSuccess(exit)) throw new Error("expected a successful exit");
  return exit.value as PullRequestDetail;
};

const LIST_RESULT: PullRequestListResult = {
  viewers: { "github.com": "bilal", "gitlab.com": "bilal.hassan" },
  providers: [
    {
      host: "github.com",
      kind: SourceControlProviderKind.make("github"),
      searchesOnHost: true,
      projectCount: 1,
      configured: true,
      detail: null,
    },
    {
      host: "gitlab.com",
      kind: SourceControlProviderKind.make("gitlab"),
      searchesOnHost: true,
      projectCount: 1,
      configured: false,
      detail: "glab is not installed.",
    },
  ],
  entries: [
    {
      provider: SourceControlProviderKind.make("github"),
      host: "github.com",
      projectId: "project-1" as PullRequestListResult["entries"][number]["projectId"],
      projectTitle: "t3code",
      repository: "pingdotgg/t3code",
      number: 1,
      title: "Add a pull requests page",
      url: "https://github.com/pingdotgg/t3code/pull/1",
      author: { login: "octocat", name: null, avatarUrl: null },
      headBranch: "feat/page",
      baseBranch: "main",
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      additions: 1,
      deletions: 0,
      createdAt: "2026-07-01T00:00:00Z",
      updatedAt: "2026-07-02T00:00:00Z",
      viewerReviewRequested: false,
      labels: [{ name: "backend", color: null }],
    },
  ],
  errors: [],
  truncated: false,
  nextCursors: { "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|1" },
};

describe("PullRequestListResult", () => {
  /**
   * The RPC builds this codec at call time, so a shape it cannot lower — an open-keyed record
   * with an optional value, for one — fails as an interrupted request rather than as a schema
   * error.
   */
  it("round-trips through the JSON codec the RPC serializes with", () => {
    const codec = Schema.toCodecJson(PullRequestListResult);

    const decoded = Schema.decodeSync(codec)(Schema.encodeUnknownSync(codec)(LIST_RESULT));

    expect(decoded).toStrictEqual(LIST_RESULT);
  });
});

const decodePullRequestDiffInput = Schema.decodeSync(PullRequestDiffInput);

describe("PullRequestDiffResult", () => {
  it("keeps omitted file names that differ only by a trailing space", () => {
    const codec = Schema.toCodecJson(PullRequestDiffResult);
    const result = {
      patch: "",
      truncated: true,
      nextCursor: null,
      omittedFileStats: [
        { path: "report.txt", additions: 1, deletions: 0 },
        { path: "report.txt ", additions: 2, deletions: 0 },
      ],
    };

    expect(Schema.decodeSync(codec)(Schema.encodeUnknownSync(codec)(result))).toStrictEqual(result);
  });

  it("reads back a withheld file whose name ends in a space", () => {
    const input = decodePullRequestDiffInput({
      projectId: "project-1",
      repository: "owner/repo",
      number: 1,
      path: "report.txt ",
    });

    expect(input.path).toBe("report.txt ");
  });
});

describe("PullRequestCapabilities", () => {
  const base = {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: true,
    review: { inlineComment: true, reply: true, resolve: true, verdicts: [] },
    reviewers: { request: true, listCandidates: true },
  };

  it("loads a newer server's detail response, dropping unknown options in order", () => {
    const options = {
      actions: ["close", "archive", "merge"],
      verdicts: ["request-changes", "block", "approve"],
      updateMethods: ["rebase", "fast-forward", "merge"],
    };
    const detail = {
      ...LIST_RESULT.entries[0],
      workspaceRoot: "/workspace/t3code",
      body: "",
      changedFiles: 1,
      mergedAt: null,
      closedAt: null,
      reviewers: [],
      checks: [],
      mergeCapabilities: { merge: true, squash: true, rebase: true },
      capabilities: {
        ...base,
        actions: options.actions,
        mergeMethods: ["squash", "semi-linear", "merge"],
        updateMethods: options.updateMethods,
        review: { ...base.review, verdicts: options.verdicts },
      },
      viewerPermissions: { ...options, comment: true, resolve: true, requestReviewers: true },
    };
    const decoded = decodeDetail(detail);

    expect(decoded.capabilities).toEqual({
      ...base,
      actions: ["close", "merge"],
      mergeMethods: ["squash", "merge"],
      updateMethods: ["rebase", "merge"],
      review: { ...base.review, verdicts: ["request-changes", "approve"] },
    });
    expect(decoded.viewerPermissions).toEqual({
      actions: ["close", "merge"],
      verdicts: ["request-changes", "approve"],
      updateMethods: ["rebase", "merge"],
      comment: true,
      resolve: true,
      requestReviewers: true,
    });
    expect(decoded.title).toBe(detail.title);
  });
});

describe("resolvePullRequestAuthorFilter", () => {
  it("reads me as the signed-in account on the host", () => {
    expect(resolvePullRequestAuthorFilter("me", "bilal")).toBe("bilal");
    expect(resolvePullRequestAuthorFilter(" @Me ", "bilal")).toBe("bilal");
  });

  it("keeps me as a literal login when the host has no viewer", () => {
    expect(resolvePullRequestAuthorFilter("me", null)).toBe("me");
    expect(resolvePullRequestAuthorFilter("@me", " ")).toBe("@me");
  });

  it("passes any other login through trimmed", () => {
    expect(resolvePullRequestAuthorFilter(" ana ", "bilal")).toBe("ana");
    expect(resolvePullRequestAuthorFilter("meredith", "bilal")).toBe("meredith");
  });
});

const decodeReviewThread = Schema.decodeSync(PullRequestReviewThread);

describe("PullRequestSubmitReviewInput", () => {
  const codec = Schema.toCodecJson(PullRequestSubmitReviewInput);
  const withPaths = (path: string, oldPath: string) => ({
    projectId: ProjectId.make("project-1"),
    repository: "pingdotgg/t3code",
    number: 1,
    verdict: "comment" as const,
    body: "",
    comments: [{ path, oldPath, position: { kind: "added" as const, newLine: 1 }, body: "x" }],
  });

  it("keeps whitespace in inline comment paths, since filenames may contain it", () => {
    for (const input of [withPaths(" note.txt", "old.txt "), withPaths(" ", "  ")]) {
      expect(Schema.decodeSync(codec)(Schema.encodeSync(codec)(input))).toStrictEqual(input);
    }
    expect(() => Schema.decodeSync(codec)(withPaths("", "old.txt"))).toThrow();
    expect(() => Schema.decodeSync(codec)(withPaths("note.txt", ""))).toThrow();
  });

  it("keeps whitespace in a review thread's path so it stays on its diff file", () => {
    const thread = decodeReviewThread({
      id: "thread-1",
      path: " note.txt",
      line: 3,
      side: "right",
      isResolved: false,
      isOutdated: false,
      comments: [],
    });
    expect(thread.path).toBe(" note.txt");
  });
});

describe("PullRequestOperationError", () => {
  // Cloudflare swaps an origin 502 for its own body without CORS headers, so a
  // client behind a T3 Connect tunnel sees a transport error instead of this error.
  it.effect("answers with a status a Cloudflare tunnel passes through", () =>
    Effect.gen(function* () {
      const error = new PullRequestOperationError({
        operation: "diff",
        detail: "gitlab requests to gitlab.com are paused until the rate limit resets.",
      });
      const response = yield* error[HttpServerRespondable.symbol]();
      expect(response.status).not.toBe(502);
      expect(PullRequestOperationError.ast.annotations?.httpApiStatus).not.toBe(502);
    }),
  );
});

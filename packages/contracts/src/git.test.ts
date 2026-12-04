import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  GitActionProgressEvent,
  GitCommandError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestMaterializationError,
  GitPullRequestRefInput,
  GitRunStackedActionInput,
  VcsCreateRefInput,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsPullInput,
  VcsRef,
  VcsRemoveWorktreeInput,
  VcsStatusInput,
  VcsStatusSubscriptionInput,
  VcsSwitchRefInput,
} from "./git.ts";
import { WorktreeMcpHandoffInput } from "./worktreeMcp.ts";
import { PullRequestDiffFileContentsInput } from "./pullRequest.ts";
import {
  ReviewBranchCommitsInput,
  ReviewDiffFileContentsInput,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
} from "./review.ts";

const encodeVcsRef = Schema.encodeUnknownSync(VcsRef);
const decodeVcsRef = Schema.decodeUnknownSync(VcsRef);
const encodeCreateWorktreeInput = Schema.encodeUnknownSync(VcsCreateWorktreeInput);
const decodeCreateWorktreeInput = Schema.decodeUnknownSync(VcsCreateWorktreeInput);
const encodeListRefsInput = Schema.encodeUnknownSync(VcsListRefsInput);
const decodeListRefsInput = Schema.decodeUnknownSync(VcsListRefsInput);
const decodeWorktreeHandoffInput = Schema.decodeUnknownSync(WorktreeMcpHandoffInput);
const decodeGitCommandError = Schema.decodeUnknownSync(Schema.toCodecJson(GitCommandError));
const decodePreparePullRequestThreadResult = Schema.decodeUnknownSync(
  GitPreparePullRequestThreadResult,
);
const decodeRunStackedActionInput = Schema.decodeUnknownSync(GitRunStackedActionInput);
const encodeRunStackedActionInput = Schema.encodeUnknownSync(GitRunStackedActionInput);
const decodeReviewDiffFileContentsInput = Schema.decodeUnknownSync(ReviewDiffFileContentsInput);
const encodeReviewDiffFileContentsInput = Schema.encodeUnknownSync(ReviewDiffFileContentsInput);
const decodePullRequestDiffFileContentsInput = Schema.decodeUnknownSync(
  PullRequestDiffFileContentsInput,
);
const encodePullRequestDiffFileContentsInput = Schema.encodeUnknownSync(
  PullRequestDiffFileContentsInput,
);

describe("GitCommandError", () => {
  it("decodes an unknown failure reason as absent", () => {
    const error = decodeGitCommandError({
      _tag: "GitCommandError",
      operation: "GitVcsDriver.createWorktree",
      command: "git",
      cwd: "/repo",
      detail: "git worktree add failed",
      reason: "added_by_a_newer_server",
    });

    expect(error.reason).toBeUndefined();
    expect(error.message).toBe(
      "Git command failed in GitVcsDriver.createWorktree (/repo): git worktree add failed",
    );
  });
});

describe("GitPreparePullRequestThreadResult", () => {
  it("defaults legacy responses to the pull request head", () => {
    const parsed = decodePreparePullRequestThreadResult({
      pullRequest: {
        number: 42,
        title: "PR threads",
        url: "https://github.com/pingdotgg/codething-mvp/pull/42",
        baseBranch: "main",
        headBranch: "feature/pr-threads",
        state: "open",
      },
      branch: "feature/pr-threads",
      worktreePath: "/tmp/pr-threads",
    });

    expect(parsed.isOnPullRequestHead).toBe(true);
  });
});

describe("Git file paths", () => {
  it.each([
    {
      operation: "commit",
      decode: decodeRunStackedActionInput,
      encode: encodeRunStackedActionInput,
      input: {
        actionId: "action-1",
        cwd: "/repo",
        action: "commit",
        filePaths: [" leading.txt", "trailing.txt "],
      },
    },
    {
      operation: "local diff expansion",
      decode: decodeReviewDiffFileContentsInput,
      encode: encodeReviewDiffFileContentsInput,
      input: {
        cwd: "/repo",
        sourceKind: "working-tree",
        changeType: "rename-changed",
        baseRef: "HEAD",
        headRef: null,
        oldPath: " leading.txt",
        newPath: "trailing.txt ",
      },
    },
    {
      operation: "pull request diff expansion",
      decode: decodePullRequestDiffFileContentsInput,
      encode: encodePullRequestDiffFileContentsInput,
      input: {
        projectId: "project-1",
        repository: "owner/repo",
        number: 1,
        changeType: "rename-changed",
        oldPath: " leading.txt",
        newPath: "trailing.txt ",
      },
    },
  ])("preserves leading and trailing whitespace for $operation", ({ decode, encode, input }) => {
    expect(decode(input)).toEqual(input);
    expect(encode(input)).toEqual(input);
  });
});

describe("Git ref names", () => {
  it.each(["origin/release/v2\u3000", "\u00a0release", "\u3000"])(
    "keeps Unicode whitespace at the edges of %j across the wire",
    (name) => {
      const ref = { name, upstreamRef: `refs/remotes/${name}`, current: false, isDefault: false };
      const wireRef = encodeVcsRef({ ...ref, worktreePath: null });
      expect(decodeVcsRef(wireRef)).toMatchObject(ref);

      const input = { cwd: "/repo", refName: name, newRefName: name, baseRefName: name };
      const wireInput = encodeCreateWorktreeInput({ ...input, path: null });
      expect(decodeCreateWorktreeInput(wireInput)).toMatchObject(input);

      const handoff = { branch: name, baseRef: name, startFromOrigin: true };
      expect(decodeWorktreeHandoffInput(handoff)).toEqual(handoff);

      const listInput = { cwd: "/repo", query: name };
      expect(decodeListRefsInput(encodeListRefsInput(listInput))).toEqual(listInput);
    },
  );

  it("still trims ASCII whitespace and rejects a blank name", () => {
    expect(
      decodeCreateWorktreeInput({ cwd: "/repo", refName: " \tmain\n", path: null }).refName,
    ).toBe("main");
    expect(() => decodeCreateWorktreeInput({ cwd: "/repo", refName: " \t", path: null })).toThrow();
    expect(decodeListRefsInput({ cwd: "/repo", query: " \tmain\n" }).query).toBe("main");
    expect(() => decodeListRefsInput({ cwd: "/repo", query: " \t" })).toThrow();
  });

  it("accepts a ref search for a valid branch name longer than 256 characters", () => {
    const name = `${"a".repeat(140)}/${"b".repeat(140)}`;
    expect(decodeListRefsInput({ cwd: "/repo", query: name }).query).toBe(name);
  });
});

describe("Git repository and worktree paths", () => {
  const pathSchemas: ReadonlyArray<{
    readonly schema: Schema.Top;
    readonly payload: (path: string) => Record<string, unknown>;
    readonly field?: string;
  }> = [
    { schema: ReviewDiffPreviewInput, payload: (cwd) => ({ cwd, sourceKind: "working-tree" }) },
    { schema: ReviewBranchCommitsInput, payload: (cwd) => ({ cwd }) },
    {
      schema: ReviewDiffFileContentsInput,
      payload: (cwd) => ({
        cwd,
        sourceKind: "working-tree",
        changeType: "change",
        baseRef: "HEAD",
        headRef: null,
        oldPath: "file.txt",
        newPath: "file.txt",
      }),
    },
    {
      schema: Schema.toCodecJson(ReviewDiffPreviewResult),
      payload: (cwd) => ({ cwd, generatedAt: "2026-12-02T00:00:00.000Z", sources: [] }),
    },
    { schema: VcsInitInput, payload: (cwd) => ({ cwd }) },
    { schema: VcsCreateWorktreeInput, payload: (cwd) => ({ cwd, refName: "main", path: null }) },
    { schema: VcsRemoveWorktreeInput, payload: (cwd) => ({ cwd, path: "/worktree" }) },
    {
      schema: VcsCreateWorktreeInput,
      field: "path",
      payload: (path) => ({ cwd: "/repo", refName: "main", path }),
    },
    {
      schema: VcsRemoveWorktreeInput,
      field: "path",
      payload: (path) => ({ cwd: "/repo", path }),
    },
    {
      schema: VcsCreateWorktreeResult,
      field: "worktree.path",
      payload: (path) => ({ worktree: { path, refName: "main" } }),
    },
    {
      schema: VcsRef,
      field: "worktreePath",
      payload: (worktreePath) => ({ name: "main", current: true, isDefault: true, worktreePath }),
    },
    {
      schema: GitPreparePullRequestThreadResult,
      field: "worktreePath",
      payload: (worktreePath) => ({
        pullRequest: {
          number: 42,
          title: "PR threads",
          url: "https://github.com/owner/repo/pull/42",
          baseBranch: "main",
          headBranch: "feature/test",
          state: "open",
        },
        branch: "feature/test",
        worktreePath,
        isOnPullRequestHead: true,
      }),
    },
    { schema: GitPullRequestRefInput, payload: (cwd) => ({ cwd, reference: "42" }) },
    {
      schema: GitPreparePullRequestThreadInput,
      payload: (cwd) => ({ cwd, reference: "42", mode: "local" }),
    },
    {
      schema: Schema.toCodecJson(GitPullRequestMaterializationError),
      payload: (cwd) => ({
        _tag: "GitPullRequestMaterializationError",
        cwd,
        pullRequestNumber: 42,
        headRepository: null,
        headBranch: "feature/test",
        localBranch: "feature/test",
        cause: "fetch failed",
      }),
    },
    { schema: VcsStatusInput, payload: (cwd) => ({ cwd }) },
    { schema: VcsStatusSubscriptionInput, payload: (cwd) => ({ cwd, includeRemote: false }) },
    { schema: VcsListRefsInput, payload: (cwd) => ({ cwd, refKind: "local" }) },
    { schema: VcsPullInput, payload: (cwd) => ({ cwd }) },
    {
      schema: GitRunStackedActionInput,
      payload: (cwd) => ({ actionId: "action-1", cwd, action: "commit" }),
    },
    { schema: VcsCreateRefInput, payload: (cwd) => ({ cwd, refName: "feature/test" }) },
    { schema: VcsSwitchRefInput, payload: (cwd) => ({ cwd, refName: "main" }) },
    {
      schema: GitActionProgressEvent,
      payload: (cwd) => ({
        actionId: "action-1",
        cwd,
        action: "commit",
        kind: "action_started",
        phases: ["commit"],
      }),
    },
  ];

  it.each(["/workspace/repo ", " repo"])(
    "preserves literal edge whitespace in path %j",
    (literalPath) => {
      for (const { schema, payload, field = "cwd" } of pathSchemas) {
        const wire = payload(literalPath);
        const codec = schema as Schema.Codec<unknown, unknown>;
        const decoded = Schema.decodeSync(codec)(wire);
        expect(decoded).toHaveProperty(field, literalPath);
        expect(Schema.encodeSync(codec)(decoded)).toEqual(wire);
      }
    },
  );

  it("still rejects blank repository and worktree paths", () => {
    for (const { schema, payload } of pathSchemas) {
      expect(() =>
        Schema.decodeSync(schema as Schema.Codec<unknown, unknown>)(payload("   ")),
      ).toThrow();
    }
  });
});

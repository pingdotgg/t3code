import { GitCommandError } from "@t3tools/contracts/git";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { type ReviewDiffPreviewSourceKind } from "@t3tools/contracts/review";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";

/** One changed file: its hunks, as `git diff` prints them after the file's header. */
export interface FakeReviewFile {
  readonly path: string;
  readonly hunks: string;
  /** Untracked by git: a working tree's tracked-only read leaves it for the completion. */
  readonly untracked?: boolean;
}

/** The changes git reports for one scope of the checkout. */
export interface FakeReviewSource {
  readonly files: ReadonlyArray<FakeReviewFile>;
}

/** A commit on the branch, newest first. */
export interface FakeReviewCommit extends FakeReviewSource {
  readonly sha: string;
  readonly subject: string;
}

/** A tracked repository a thread's turn changed, apart from the thread's own folder. */
export interface FakeTurnRepository {
  readonly name: string;
  readonly files: ReadonlyArray<FakeReviewFile>;
}

/** What git reports for the checkout, and what each thread's turns changed. */
export interface ReviewOptions {
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly branch?: FakeReviewSource;
  readonly workingTree?: FakeReviewSource;
  readonly commits?: ReadonlyArray<FakeReviewCommit>;
  /** The scan that completes a tracked-only read; it fails the first time when set. */
  readonly untrackedScan?: "fails-once";
  /** Each thread's latest turn, by thread id. */
  readonly turns?: Readonly<
    Record<
      string,
      {
        readonly files?: ReadonlyArray<FakeReviewFile>;
        readonly repositories?: ReadonlyArray<FakeTurnRepository>;
      }
    >
  >;
}

const patchOf = (file: FakeReviewFile) =>
  `diff --git a/${file.path} b/${file.path}\n--- a/${file.path}\n+++ b/${file.path}\n${file.hunks}`;
const count = (file: FakeReviewFile, mark: "+" | "-") =>
  file.hunks.split("\n").filter((line) => line.startsWith(mark)).length;
const statOf = (file: FakeReviewFile) => ({
  path: file.path,
  previousPath: null,
  changeType: "change" as const,
  additions: count(file, "+"),
  deletions: count(file, "-"),
});

/** A content hash of the preview, so two previews of different changes never share one. */
const hashOf = (text: string) => {
  let hash = 5381;
  for (let index = 0; index < text.length; index++) {
    hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16);
};

/** The checkout's review previews, a file's patch at a time when deferred, and turn diffs. */
export const install = (ctx: ServerContext, options: ReviewOptions = {}) => {
  const baseRef = options.baseRef ?? "main";
  const headRef = options.headRef ?? "feature";
  const sourceOf = (kind: ReviewDiffPreviewSourceKind, commitSha: string | undefined) =>
    kind === "commit"
      ? options.commits?.find((commit) => commit.sha === commitSha)
      : kind === "branch-range"
        ? options.branch
        : options.workingTree;
  const previewOf = (
    kind: ReviewDiffPreviewSourceKind,
    source: FakeReviewSource,
    files: ReadonlyArray<FakeReviewFile>,
    patches: boolean,
  ) => ({
    id: kind,
    kind,
    title: kind,
    baseRef: kind === "working-tree" ? null : baseRef,
    headRef: kind === "working-tree" ? null : headRef,
    diff: patches ? files.map(patchOf).join("") : "",
    diffHash: hashOf(`${kind}\0${files.map(patchOf).join("\0")}`),
    truncated: false,
    // apps/server GitVcsDriverCore: a metadata-only list read defers every patch to its file's read.
    ...(!patches ? { patchesDeferred: true } : {}),
    files: files.map(statOf),
  });

  let untrackedFailures = options.untrackedScan === "fails-once" ? 1 : 0;
  const previews = answer(ctx.host, WS_METHODS.reviewGetDiffPreview, (input) => {
    if (input.completionToken !== undefined && untrackedFailures > 0) {
      untrackedFailures -= 1;
      return Effect.fail(
        new GitCommandError({
          operation: "review.untracked",
          command: "git ls-files --others",
          cwd: input.cwd,
          detail: "untracked scan failed",
        }),
      );
    }
    return Effect.map(DateTime.now, (generatedAt) => {
      // A server with `reviewFileGroups` answers a group of files with one source each.
      if (input.files !== undefined) {
        return {
          cwd: input.cwd,
          generatedAt,
          sources: input.files.flatMap(({ path, sourceKind }) => {
            const source = sourceOf(sourceKind, input.commitSha);
            const file = source?.files.find((candidate) => candidate.path === path);
            return source === undefined || file === undefined
              ? []
              : [previewOf(sourceKind, source, [file], true)];
          }),
        };
      }
      if (input.file !== undefined) {
        const { path, sourceKind } = input.file;
        const source = sourceOf(sourceKind, input.commitSha);
        const file = source?.files.find((candidate) => candidate.path === path);
        if (source === undefined || file === undefined) ctx.miss(`the patch of ${path}`);
        return {
          cwd: input.cwd,
          generatedAt,
          sources:
            source === undefined || file === undefined
              ? []
              : [previewOf(sourceKind, source, [file], true)],
        };
      }
      const kinds: ReadonlyArray<ReviewDiffPreviewSourceKind> =
        input.commitSha !== undefined
          ? ["commit"]
          : input.sourceKind !== undefined
            ? [input.sourceKind]
            : ["working-tree", "branch-range"];
      // A tracked-only read leaves the untracked files to a second read that completes it.
      const tracked = input.trackedOnly === true && input.completionToken === undefined;
      const sources = kinds.flatMap((kind) => {
        const source = sourceOf(kind, input.commitSha);
        if (source === undefined) return [];
        const files = tracked
          ? source.files.filter((file) => file.untracked !== true)
          : source.files;
        return [previewOf(kind, source, files, input.metadataOnly !== true)];
      });
      const pending =
        tracked &&
        kinds.some((kind) => sourceOf(kind, input.commitSha)?.files.some((file) => file.untracked));
      return {
        cwd: input.cwd,
        generatedAt,
        sources,
        ...(pending ? { incomplete: true, completionToken: "untracked" } : {}),
      };
    });
  });

  answer(ctx.host, WS_METHODS.reviewGetBranchCommits, () => ({
    commits: (options.commits ?? []).map(({ sha, subject }) => ({
      sha,
      subject,
      committedAt: "2026-01-01T00:00:00.000Z",
    })),
    truncated: false,
  }));

  const turnDiffs = answer(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
    ({ threadId, fromTurnCount, toTurnCount }) => {
      const turn = options.turns?.[threadId];
      if (turn === undefined) ctx.miss(`the turn diff of ${threadId}`);
      return {
        threadId,
        fromTurnCount,
        toTurnCount,
        diff: (turn?.files ?? []).map(patchOf).join(""),
        ...(turn?.repositories === undefined
          ? {}
          : {
              repositories: turn.repositories.map((repository) => ({
                repositoryPath: `/repos/${repository.name}`,
                name: repository.name,
                relativePath: repository.name,
                diff: repository.files.map(patchOf).join(""),
              })),
            }),
      };
    },
  );

  return { previews, turnDiffs };
};

export type FakeReview = ReturnType<typeof install>;

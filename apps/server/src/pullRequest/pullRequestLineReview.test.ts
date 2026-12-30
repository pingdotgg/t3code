import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestOperationError,
  type PullRequestDiffResult,
  type PullRequestSubmitReviewInput,
} from "@t3tools/contracts/pullRequest";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  submitLineReview,
  type LineReviewHost,
  type PullRequestLineReviewInput,
} from "./pullRequestLineReview.ts";

const ref = { projectId: ProjectId.make("project"), repository: "acme/app", number: 42 };

const patchOf = (file: string) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,1 @@\n-old\n+new\n`;

const review = (
  comments: PullRequestLineReviewInput["comments"],
  verdict: PullRequestLineReviewInput["verdict"] = "comment",
  body = "",
): PullRequestLineReviewInput => ({ ...ref, verdict, body, comments });

function recordingHost(host: Partial<LineReviewHost>) {
  const reviews: Array<PullRequestSubmitReviewInput> = [];
  const diffReads: Array<string | undefined> = [];
  const diff = host.diff ?? (() => Effect.die("diff not expected"));
  return {
    reviews,
    diffReads,
    host: {
      checksLines: host.checksLines ?? false,
      diff: (input) => {
        diffReads.push(input.cursor);
        return diff(input);
      },
      submitReview: host.submitReview ?? ((input) => Effect.sync(() => void reviews.push(input))),
    } satisfies LineReviewHost,
  };
}

describe("submitLineReview", () => {
  it.effect("places review comments by the diff page that shows their line", () =>
    Effect.gen(function* () {
      const pages: Record<string, PullRequestDiffResult> = {
        first: {
          patch:
            "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n",
          truncated: false,
          nextCursor: "second",
        },
        second: {
          patch:
            "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -9,1 +9,2 @@\n kept\n+added\n" +
            "diff --git a/old.ts b/renamed.ts\n--- a/old.ts\n+++ b/renamed.ts\n@@ -1,2 +1,2 @@\n kept\n-before\n+after\n",
          truncated: false,
          nextCursor: null,
        },
      };
      const { host, reviews } = recordingHost({
        diff: (input) => Effect.succeed(pages[input.cursor ?? "first"]!),
      });
      yield* submitLineReview(
        host,
        review(
          [
            { path: "b.ts", line: 10, startLine: 9, body: "Why?" },
            { path: "a.ts", line: 1, side: "old", body: "Keep this." },
            { path: "renamed.ts", line: 2, startLine: 1, body: "Check rename." },
          ],
          "request-changes",
          "Two things.",
        ),
      );
      expect(reviews).toMatchObject([
        {
          number: 42,
          verdict: "request-changes",
          body: "Two things.",
          comments: [
            {
              path: "b.ts",
              position: { kind: "added", newLine: 10 },
              startPosition: { kind: "context", oldLine: 9, newLine: 9, side: "right" },
            },
            { path: "a.ts", position: { kind: "deleted", oldLine: 1 } },
            {
              path: "renamed.ts",
              oldPath: "old.ts",
              position: { kind: "added", newLine: 2 },
              startPosition: { kind: "context", oldLine: 1, newLine: 1, side: "right" },
            },
          ],
        },
      ]);
      expect(reviews[0]!.comments[0]).not.toHaveProperty("oldPath");
      expect(reviews[0]!.comments[1]).not.toHaveProperty("oldPath");

      const failure = (comments: PullRequestLineReviewInput["comments"]) =>
        submitLineReview(host, review(comments)).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      // A line the diff never shows fails before anything is posted.
      expect(yield* failure([{ path: "a.ts", line: 40, body: "Here?" }])).toContain(
        "a.ts line 40 (new side) is not in this PR's diff",
      );
      // A range whose start the diff shows names its end, the line that is missing.
      expect(yield* failure([{ path: "b.ts", line: 40, startLine: 9, body: "Here?" }])).toContain(
        "b.ts line 40 (new side) is not in this PR's diff",
      );
      // A range whose end the diff shows still names its start.
      expect(yield* failure([{ path: "b.ts", line: 10, startLine: 2, body: "Here?" }])).toContain(
        "b.ts line 2 (new side) is not in this PR's diff",
      );
      expect(reviews).toHaveLength(1);
    }),
  );

  it.effect("reads the diff until it places a comment on a late page", () =>
    Effect.gen(function* () {
      const lastPage = 12;
      const { host, reviews } = recordingHost({
        diff: (input) => {
          const page = Number(input.cursor ?? "1");
          return Effect.succeed({
            patch: patchOf(`f${page}.ts`),
            truncated: false,
            nextCursor: page === lastPage ? null : String(page + 1),
          });
        },
      });
      yield* submitLineReview(host, review([{ path: `f${lastPage}.ts`, line: 1, body: "Late." }]));
      expect(reviews[0]?.comments).toMatchObject([
        { path: `f${lastPage}.ts`, position: { kind: "added", newLine: 1 } },
      ]);
    }),
  );

  it.effect("sends line comments unread when the host checks lines itself", () =>
    Effect.gen(function* () {
      const { host, reviews, diffReads } = recordingHost({
        checksLines: true,
        diff: () => Effect.succeed({ patch: patchOf("a.ts"), truncated: false, nextCursor: null }),
      });
      const refusing: LineReviewHost = {
        ...host,
        submitReview: (input) =>
          input.comments.some((comment) => comment.path === "gone.ts")
            ? Effect.fail(
                new PullRequestOperationError({
                  operation: "submitReview",
                  detail: "Unprocessable Entity.",
                }),
              )
            : host.submitReview(input),
      };
      // A file past any diff page the tool could read still takes a comment.
      yield* submitLineReview(
        refusing,
        review([
          { path: "late.ts", line: 12, startLine: 10, body: "Range." },
          { path: "late.ts", line: 3, side: "old", body: "Removed." },
        ]),
      );
      expect(diffReads).toEqual([]);
      expect(reviews[0]?.comments).toEqual([
        {
          path: "late.ts",
          position: { kind: "added", newLine: 12 },
          startPosition: { kind: "added", newLine: 10 },
          body: "Range.",
        },
        { path: "late.ts", position: { kind: "deleted", oldLine: 3 }, body: "Removed." },
      ]);

      // When the host refuses, the diff names the line it could not place.
      const error = yield* submitLineReview(
        refusing,
        review([{ path: "gone.ts", line: 4, body: "Here?" }]),
      ).pipe(Effect.flip);
      expect(error.message).toContain("gone.ts line 4 (new side) is not in this PR's diff");
      expect(diffReads).toEqual([undefined]);
    }),
  );
});

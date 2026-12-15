import type { PullRequestComment } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { reviewCommentContextLabel } from "../panel/reviewCommentContext.ts";
import { buildPullRequestCommentContext, remarkSubject } from "./pullRequestRemark.ts";

const url = "https://github.com/pingdotgg/t3code/pull/42";
const pullRequest = { number: 42, url, reviewThreads: [] };
const remark = (id: string, body: string): PullRequestComment => ({
  id,
  kind: "issue-comment",
  author: { login: "octocat", name: null, avatarUrl: null },
  body,
  createdAt: "2026-07-03T00:00:00Z",
  url: null,
  path: null,
  reviewState: null,
});
const review = (body: string): PullRequestComment => ({
  ...remark("r9", body),
  kind: "review",
  url: `${url}#pullrequestreview-9`,
  reviewState: "COMMENTED",
});
const lineComment = (id: string, reviewUrl: string, body: string) => ({
  id,
  author: { login: "octocat", name: null, avatarUrl: null },
  body,
  createdAt: "2026-07-03T00:00:00Z",
  url: `${url}#discussion_${id}`,
  reviewUrl,
});
const reviewThreads = [
  {
    id: "t1",
    path: "src/main.rs",
    line: 12,
    side: "right" as const,
    isResolved: false,
    isOutdated: false,
    comments: [
      lineComment("r1", `${url}#pullrequestreview-9`, "This doc comment belongs below."),
      lineComment("r2", `${url}#pullrequestreview-10`, "Moved."),
    ],
  },
];

describe("adding a remark to the chat, as apps/web", () => {
  it("reads as the remark's author rather than as the pull request itself", () => {
    const context = buildPullRequestCommentContext(pullRequest, {
      kind: "comment",
      comment: remark("c1", "Why not reuse the existing parser?"),
    });
    expect(context && reviewCommentContextLabel(context)).toBe("#42 @octocat comment");
    expect(context?.text).toBe("octocat: Why not reuse the existing parser?");
  });

  it("gives a GitHub review summary its link and the line comments it posted", () => {
    const comment = review("One misplaced doc comment inline.");
    expect(
      buildPullRequestCommentContext(
        { ...pullRequest, reviewThreads, reviewThreadsTruncated: false },
        { kind: "comment", comment },
      )?.text,
    ).toBe(
      [
        "octocat: One misplaced doc comment inline.",
        `Review: ${url}#pullrequestreview-9`,
        "Line comments in this review:\n\noctocat on `src/main.rs` line 12: This doc comment belongs below.",
      ].join("\n\n"),
    );
    // A failed or partial thread read must not read as a review with no line comments.
    expect(
      buildPullRequestCommentContext(
        { ...pullRequest, reviewThreadsTruncated: true },
        { kind: "comment", comment },
      )?.text,
    ).toBe(
      [
        "octocat: One misplaced doc comment inline.",
        `Review: ${url}#pullrequestreview-9`,
        "No line comments from this review were loaded.",
        "More may exist; see the review link.",
      ].join("\n\n"),
    );
    const long = buildPullRequestCommentContext(
      { ...pullRequest, reviewThreads, reviewThreadsTruncated: false },
      { kind: "comment", comment: review(`Summary ${"x".repeat(15_990)}`) },
    )?.text;
    expect(long).toContain("This doc comment belongs below.");
    expect(long).toContain("more characters of the review summary are omitted");
  });

  it("keeps a flag or joined emoji at a long review summary's cut whole", () => {
    const after = [`Review: ${url}#pullrequestreview-9`, "This review posted no line comments."];
    const room = 16_000 - after.join("\n\n").length - 200;
    const kept = (emoji: string, before: number) => {
      const body = `${"x".repeat(room - "octocat: ".length - before)}${emoji}${"x".repeat(100)}`;
      const text =
        buildPullRequestCommentContext(
          { ...pullRequest, reviewThreadsTruncated: false },
          { kind: "comment", comment: review(body) },
        )?.text ?? "";
      return text.slice(0, text.indexOf("\n… "));
    };
    expect(kept("🇧🇩", 2).slice(-3)).toBe("xxx");
    expect(kept("👨‍👩‍👧", 3).slice(-3)).toBe("xxx");
  });

  it("drops a bot's bookkeeping so it cannot crowd the remark out of the bound", () => {
    const context = buildPullRequestCommentContext(pullRequest, {
      kind: "comment",
      comment: remark(
        "c1",
        `<!-- ${"state".repeat(400)} -->\nThis leaks the token.\n\n\`\`\`html\n<!-- kept -->\n\`\`\``,
      ),
    });
    expect(context?.text).toBe("octocat: This leaks the token.\n\n```html\n<!-- kept -->\n```");
    expect(
      buildPullRequestCommentContext(pullRequest, {
        kind: "comment",
        comment: remark("c2", "<!-- only bookkeeping -->"),
      }),
    ).toBeNull();
  });

  it("a remark on a line goes as its whole conversation", () => {
    const activity = { comments: [], reviewThreads, overviewThreads: [] };
    const subject = remarkSubject(activity, "comment", "r2");
    expect(subject).toEqual({ kind: "thread", thread: reviewThreads[0] });
    const context = subject && buildPullRequestCommentContext(pullRequest, subject);
    expect(context?.id).toBe(`pr-comment:${url}:thread:t1`);
    expect(context?.text).toBe("octocat: This doc comment belongs below.\noctocat: Moved.");
    expect(remarkSubject(activity, "thread", "missing")).toBeNull();
  });
});

import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import * as GitCafePullRequestJson from "./gitCafePullRequestJson.ts";
const decodeComments = Schema.decodeUnknownSync(GitCafePullRequestJson.GitCafeComments);
const decodeReviews = Schema.decodeUnknownSync(GitCafePullRequestJson.GitCafeReviews);
const decodeCommits = Schema.decodeUnknownSync(GitCafePullRequestJson.GitCafeCommits);
const decodeReactions = Schema.decodeUnknownSync(GitCafePullRequestJson.GitCafeReactions);
const decodeStackEnvelope = Schema.decodeUnknownSync(GitCafePullRequestJson.GitCafeStackEnvelope);
const decodeDiff = Schema.decodeUnknownSync(GitCafePullRequestJson.GitCafeDiff);
const decodeChecks = Schema.decodeUnknownSync(GitCafePullRequestJson.GitCafeChecks);

const timestamp = "2026-09-12T12:00:00Z";
const actor = {
  kind: "local",
  actorId: "act_one",
  handle: "alice",
  displayName: null,
  avatarUrl: "/avatars/one",
};
const lineComment = {
  author: actor,
  body: "Review",
  path: "file.ts",
  line: 3,
  side: "right",
  createdAt: timestamp,
  commitOid: "abcdef",
  resolvedAt: null,
};
const noReviews = decodeReviews({ items: [], next: null });
const noCommits = decodeCommits({ items: [], headOid: "abcdef", truncated: false, next: null });
const activity = (
  comments: ReadonlyArray<Record<string, unknown>>,
  extra: { readonly reactions?: unknown; readonly host?: string } = {},
) =>
  GitCafePullRequestJson.toActivity({
    comments: decodeComments({ items: comments, next: null }),
    reviews: noReviews,
    commits: noCommits,
    headOid: "abcdef",
    host: extra.host ?? "git.cafe",
    ...(extra.reactions === undefined ? {} : { reactions: decodeReactions(extra.reactions) }),
  });

describe("toActivity", () => {
  it("groups line comments by their persisted thread id and marks a paged list truncated", () => {
    const result = GitCafePullRequestJson.toActivity({
      comments: decodeComments({
        items: [
          { ...lineComment, id: "reply", threadId: "thread-one" },
          { ...lineComment, id: "other", threadId: "thread-two" },
        ],
        next: "next",
      }),
      reviews: noReviews,
      commits: noCommits,
      headOid: "abcdef",
      host: "git.cafe",
    });
    assert.deepStrictEqual(result.reviewThreads.map((thread) => thread.id).toSorted(), [
      "thread-one",
      "thread-two",
    ]);
    assert.isTrue(result.commentsTruncated);
  });

  it.each([timestamp])("takes the thread's resolution from its root: %s", (resolvedAt) => {
    const result = activity([
      { ...lineComment, id: "root", threadId: "root", resolvedAt },
      { ...lineComment, id: "reply", threadId: "root", resolvedAt: null },
    ]);
    assert.strictEqual(result.reviewThreads.length, 1);
    assert.strictEqual(result.reviewThreads[0]?.isResolved, resolvedAt !== null);
    assert.strictEqual(result.reviewThreads[0]?.comments.length, 2);
  });

  it("makes attachment links absolute on the repository's host and leaves other paths", () => {
    const body = [
      "![Before: centered profile card](/api/attachments/attach_01m6hzm1mhene8zncba8bn5fb2)",
      "![After](</api/attachments/attach_after> 'title')",
      '<img src="/api/attachments/attach_html" width="400">',
      "",
      "[shot]: /api/attachments/attach_reference",
      "![Docs](/docs/shot.png) and plain text /api/attachments/attach_text",
      'Set src="/api/attachments/attach_prose" in the configuration.',
      "Set ](/api/attachments/attach_bracket) in the configuration.",
      "",
      '`<img src="/api/attachments/attach_inline">`',
      "~~~html",
      '<img src="/api/attachments/attach_fenced">',
      "~~~",
      "",
      "    ![example](/api/attachments/attach_indented)",
    ].join("\n");
    const result = activity(
      [{ ...lineComment, id: "c", threadId: "c", path: null, line: null, side: null, body }],
      { host: "staging.git.cafe" },
    );
    assert.strictEqual(
      result.comments[0]?.body,
      [
        "![Before: centered profile card](https://staging.git.cafe/api/attachments/attach_01m6hzm1mhene8zncba8bn5fb2)",
        "![After](<https://staging.git.cafe/api/attachments/attach_after> 'title')",
        '<img src="https://staging.git.cafe/api/attachments/attach_html" width="400">',
        "",
        "[shot]: https://staging.git.cafe/api/attachments/attach_reference",
        "![Docs](/docs/shot.png) and plain text /api/attachments/attach_text",
        'Set src="/api/attachments/attach_prose" in the configuration.',
        "Set ](/api/attachments/attach_bracket) in the configuration.",
        "",
        '`<img src="/api/attachments/attach_inline">`',
        "~~~html",
        '<img src="/api/attachments/attach_fenced">',
        "~~~",
        "",
        "    ![example](/api/attachments/attach_indented)",
      ].join("\n"),
    );
  });
});

describe("toStack", () => {
  it("orders members by position and reports heads only where GitCafe gives them", () => {
    const { stack } = decodeStackEnvelope({
      stack: {
        id: "stack-one",
        number: 3,
        revision: 1,
        landingBase: "main",
        members: [
          {
            pullRequestNumber: 7,
            title: "Top",
            state: "open",
            draft: true,
            sourceBranch: "feature",
            position: 2,
          },
          {
            pullRequestNumber: 6,
            title: "Base",
            state: "merged",
            draft: false,
            sourceBranch: "base",
            headOid: "0123456789abcdef0123456789abcdef01234567",
            position: 1,
          },
        ],
      },
    });
    assert.isNotNull(stack);
    const result = GitCafePullRequestJson.toStack(stack!, {
      repository: "owner/repo",
      host: "staging.git.cafe",
    });
    assert.strictEqual(result.url, "https://staging.git.cafe/owner/repo/stacks/3");
    assert.strictEqual(result.base, "main");
    assert.deepStrictEqual(result.layers, [
      {
        number: 6,
        title: "Base",
        headBranch: "base",
        state: "merged",
        isDraft: false,
        headSha: "0123456789abcdef0123456789abcdef01234567",
      },
      { number: 7, title: "Top", headBranch: "feature", state: "open", isDraft: true },
    ]);
  });
});

describe("toDiff", () => {
  it.each([["+", ">"]])("emits one marker for an explicit %s/%s EOF pair", (origin, marker) => {
    const { patch } = GitCafePullRequestJson.toDiff(
      decodeDiff({
        items: [
          {
            path: "file.ts",
            status: "modified",
            hunks: [
              {
                oldStart: 1,
                oldLines: origin === "+" ? 0 : 1,
                newStart: 1,
                newLines: origin === "-" ? 0 : 1,
                lines: [
                  { origin, content: "value" },
                  { origin: marker, content: "\n" },
                ],
              },
            ],
          },
        ],
      }),
    );
    assert.strictEqual(patch.split("\\ No newline at end of file").length - 1, 1);
  });

  it.each([false, true])("preserves rename metadata for changed=%s", (changed) => {
    const { patch } = GitCafePullRequestJson.toDiff(
      decodeDiff({
        items: [
          {
            path: "after.ts",
            oldPath: "before.ts",
            status: "renamed",
            hunks: changed
              ? [
                  {
                    oldStart: 1,
                    oldLines: 1,
                    newStart: 1,
                    newLines: 1,
                    lines: [
                      { origin: "-", content: "before\n" },
                      { origin: "+", content: "after\n" },
                    ],
                  },
                ]
              : [],
          },
        ],
      }),
    );
    assert.include(patch, changed ? "similarity index 0%\n" : "similarity index 100%\n");
    assert.include(patch, "rename from before.ts\nrename to after.ts\n");
  });

  it("converts numeric hunk coordinates into a unified patch", () => {
    const diff = decodeDiff({
      items: [
        {
          path: "file.ts",
          oldPath: null,
          status: "modified",
          additions: 1,
          deletions: 1,
          binary: false,
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: [
                { origin: "-", content: "old\n" },
                { origin: "+", content: "new\n" },
              ],
            },
          ],
        },
      ],
      truncated: false,
    });
    assert.include(GitCafePullRequestJson.toDiff(diff).patch, "@@ -1,1 +1,1 @@\n-old\n+new\n");
  });

  it("marks an omitted patch incomplete even when GitCafe's own flag is false", () => {
    const diff = decodeDiff({
      items: [{ path: "large.ts", oldPath: null, status: "modified", tooLarge: true, hunks: [] }],
      truncated: false,
    });
    const result = GitCafePullRequestJson.toDiff(diff);
    assert.isTrue(result.truncated);
    assert.deepStrictEqual(result.omittedFileStats, [
      { path: "large.ts", additions: 0, deletions: 0 },
    ]);
  });

  it("quotes renamed and binary paths", () => {
    const { patch } = GitCafePullRequestJson.toDiff(
      decodeDiff({
        items: [
          {
            path: "new image.png",
            oldPath: "old image.png",
            status: "renamed",
            binary: true,
            hunks: [],
          },
        ],
        truncated: false,
      }),
    );
    assert.include(patch, "rename from old image.png");
    assert.include(patch, "Binary files a/old image.png and b/new image.png differ");
  });
});

describe("toChecks", () => {
  it("maps GitCafe's status and conclusion onto the shared check states", () => {
    const check = (
      status: string,
      conclusion: string | null,
      name = `${status}-${conclusion}`,
    ) => ({
      name,
      status,
      conclusion,
      summary: null,
      detailsUrl: null,
    });
    const checks = GitCafePullRequestJson.toChecks(
      decodeChecks({
        items: [
          check("queued", null),
          check("in_progress", null),
          check("completed", "success", "Build"),
          check("completed", "cancelled"),
          check("completed", "action_required"),
          check("completed", "timed_out", "Lint"),
        ],
        next: null,
      }),
    );
    assert.deepStrictEqual(
      checks.map((item) => [item.name, item.status]),
      [
        ["completed-cancelled", "cancelled"],
        ["Lint", "failure"],
        ["queued-null", "pending"],
        ["in_progress-null", "pending"],
        ["Build", "success"],
        ["completed-action_required", "action-required"],
      ],
    );
  });
});

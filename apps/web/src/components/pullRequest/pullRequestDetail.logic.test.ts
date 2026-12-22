import { SourceControlProviderKind } from "@t3tools/contracts";
import {
  ProjectId,
  type PullRequestCheck,
  type PullRequestComment,
  type PullRequestDetail,
  type PullRequestDetailView,
  type PullRequestReviewThread,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
} from "@t3tools/shared/composerContextReferences";
import {
  reviewCommentContextLabel,
  reviewCommentContextRecord,
} from "~/lib/composerContextRecords";

import {
  buildAddSelectionToAgentHandoff,
  resolveThreadPanelPullRequestAction,
  buildPullRequestCommentContext,
  buildFixFindingHandoff,
  buildFixFindingsHandoff,
  groupPullRequestTimelineConversations,
  filterPullRequestConversationItems,
  pagePullRequestConversationItems,
  pullRequestConversationItemComments,
  pullRequestConversationItems,
  appendHandoff,
  pullRequestPanelContext,
  threadPullRequestPanelTarget,
  visibleBody,
  latestPullRequestReviewOutcomes,
  mergePullRequestThreadComments,
  orderPullRequestComments,
  pullRequestCheckoutCommand,
  pullRequestLinkSubject,
  readPullRequestDetailSnapshot,
  resolveDisplayedPullRequestDetail,
  resolvePullRequestPrimaryControl,
  allowsSinglePullRequestMerge,
  pullRequestTabUsesActivity,
  planPullRequestActivityRead,
  shouldLoadPullRequestActivity,
  shouldRefreshPullRequestActivityRead,
  buildPullRequestTimeline,
  writePullRequestDetailSnapshot,
  samePullRequestReadExceptStamps,
  seenPullRequestHead,
} from "./pullRequestDetail.logic";
import type { ReviewCommentContext } from "~/reviewCommentContext";

describe("pull request checkout commands", () => {
  it("quotes shell metacharacters in Forgejo repository URLs", () => {
    expect(
      pullRequestCheckoutCommand(
        SourceControlProviderKind.make("forgejo"),
        42,
        "feature",
        null,
        "https://forgejo.local/maria/repo'$(echo nope)",
      ),
    ).toBe(
      "git fetch 'https://forgejo.local/maria/repo'\\''$(echo nope)' refs/pull/42/head && git checkout -B pulls/42 FETCH_HEAD",
    );
  });
});

const TIMELINE_SOURCE: Pick<
  PullRequestDetailView,
  "provider" | "createdAt" | "author" | "commits" | "comments" | "mergedAt" | "closedAt"
> = {
  provider: SourceControlProviderKind.make("github"),
  createdAt: "2026-07-01T00:00:00Z",
  author: { login: "octocat", name: null, avatarUrl: null },
  commits: [
    { oid: "1baf7bdcafe", messageHeadline: "add the page", committedDate: "2026-07-02T00:00:00Z" },
  ],
  comments: [
    {
      id: "c1",
      kind: "issue-comment",
      author: { login: "bilal", name: null, avatarUrl: null },
      body: "looks good",
      createdAt: "2026-07-03T00:00:00Z",
      url: null,
      path: null,
      reviewState: null,
    },
  ],
  mergedAt: null,
  closedAt: null,
};
describe("review thread comment pages", () => {
  it("appends new comments once and keeps refreshed base comments", () => {
    expect(
      mergePullRequestThreadComments(
        [
          { id: "c1", body: "refreshed" },
          { id: "c2", body: "already in base" },
        ],
        [
          { id: "c2", body: "stale page copy" },
          { id: "c3", body: "next page" },
        ],
      ),
    ).toEqual([
      { id: "c1", body: "refreshed" },
      { id: "c2", body: "already in base" },
      { id: "c3", body: "next page" },
    ]);
  });
});

describe("pull request primary control", () => {
  const open = {
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    checksState: "passing" as const,
    autoMergeEnabled: false,
    hasMergeMethod: true,
    canMerge: true,
    canMarkReady: true,
    canEnableAutoMerge: true,
  };

  // regression: #9188 pending/failing checks offered Merge instead of auto-merge
  it("moves pending and failing checks to auto-merge", () => {
    expect(resolvePullRequestPrimaryControl({ ...open, checksState: "pending" })).toBe(
      "enable-auto-merge",
    );
    expect(resolvePullRequestPrimaryControl({ ...open, checksState: "failing" })).toBe(
      "enable-auto-merge",
    );
  });
});

describe("review verdicts", () => {
  it("keeps each reviewer's last word, whatever order the host returned them in", () => {
    const review = (
      id: string,
      login: string,
      reviewState: string,
      createdAt: string,
    ): PullRequestComment => ({
      id,
      kind: "review",
      author: { login, name: null, avatarUrl: null },
      body: "",
      createdAt,
      url: null,
      path: null,
      reviewState,
    });

    expect(
      latestPullRequestReviewOutcomes([
        review("r3", "bilal", "APPROVED", "2026-07-03T00:00:00Z"),
        review("r1", "bilal", "CHANGES_REQUESTED", "2026-07-01T00:00:00Z"),
        review("r2", "octocat", "CHANGES_REQUESTED", "2026-07-02T00:00:00Z"),
        review("r4", "octocat", "COMMENTED", "2026-07-04T00:00:00Z"),
      ]).map((entry) => [entry.actor?.login, entry.outcome]),
    ).toEqual([
      ["bilal", "approved"],
      ["octocat", "changes-requested"],
    ]);
  });
});

describe("pull request timeline", () => {
  it("puts the later-listed event first at equal instants with different UTC offsets", () => {
    const commit = TIMELINE_SOURCE.commits[0]!;
    const events = buildPullRequestTimeline({
      ...TIMELINE_SOURCE,
      comments: [],
      commits: [
        { ...commit, oid: "a", committedDate: "2026-07-02T03:00:00+03:00" },
        { ...commit, oid: "b", committedDate: "2026-07-02T00:00:00Z" },
        { ...commit, oid: "c", committedDate: "2026-07-02T00:01:00Z" },
      ],
    });
    expect(events.map((e) => e.id)).toEqual(["c", "b", "a", "created"]);
  });
  it("groups conversation sections without crossing commits or PR updates", () => {
    const events = buildPullRequestTimeline({
      ...TIMELINE_SOURCE,
      comments: [
        {
          ...TIMELINE_SOURCE.comments[0]!,
          id: "new-comment-1",
          createdAt: "2026-07-04T00:00:00Z",
        },
        {
          ...TIMELINE_SOURCE.comments[0]!,
          id: "new-comment-2",
          createdAt: "2026-07-03T00:00:00Z",
        },
        {
          ...TIMELINE_SOURCE.comments[0]!,
          id: "old-comment-1",
          createdAt: "2026-07-01T12:00:00Z",
        },
        {
          ...TIMELINE_SOURCE.comments[0]!,
          id: "old-comment-2",
          createdAt: "2026-07-01T06:00:00Z",
        },
      ],
      mergedAt: "2026-07-05T00:00:00Z",
    });

    const rows = groupPullRequestTimelineConversations(events);
    expect(
      rows.map((row) =>
        row.kind === "comments"
          ? [row.kind, ...row.events.map((event) => event.id)]
          : [row.kind, row.event.id],
      ),
    ).toEqual([
      ["event", "merged"],
      ["comments", "new-comment-1", "new-comment-2"],
      ["event", "1baf7bdcafe"],
      ["comments", "old-comment-1", "old-comment-2"],
      ["event", "created"],
    ]);
  });

  it("keeps the indent of a comment that opens with indented code", () => {
    expect(visibleBody("\n\n    pnpm install\n    pnpm test\n\nBoth fail for me.\n")).toBe(
      "    pnpm install\n    pnpm test\n\nBoth fail for me.",
    );
  });
});

describe("review thread conversations", () => {
  const bot = { login: "review[bot]", name: null, avatarUrl: null, isBot: true };
  const comment = (id: string, day: number): PullRequestComment => ({
    ...TIMELINE_SOURCE.comments[0]!,
    id,
    kind: "review-comment",
    body: `Current ${id}`,
    createdAt: `2026-07-0${day}T12:00:00Z`,
    url: `https://example.test/pull/1#${id}`,
    path: "src/a.ts",
  });
  const finding = { ...comment("finding", 2), author: bot };
  const reply = {
    ...comment("reply", 4),
    reactions: [
      { content: "thumbs-up" as const, count: 2, actors: ["author"], viewerHasReacted: true },
    ],
  };
  const lastReply = comment("last-reply", 6);
  const loose = TIMELINE_SOURCE.comments[0]!;
  const comments = [finding, loose, reply, lastReply];
  const thread: PullRequestReviewThread = {
    id: "thread",
    path: "src/a.ts",
    line: 7,
    side: "right",
    isResolved: false,
    isOutdated: true,
    comments: [lastReply, { ...finding, body: "Stale finding" }, reply],
  };

  it("keeps a timeline finding and its replies in one row at the finding time", () => {
    const events = buildPullRequestTimeline({
      ...TIMELINE_SOURCE,
      comments,
      reviewThreads: [thread],
    });
    expect(events.map((event) => event.id)).toEqual(["c1", "finding", "1baf7bdcafe", "created"]);
    expect(events[1]).toMatchObject({
      id: finding.id,
      at: finding.createdAt,
      body: finding.body,
      url: finding.url,
      thread: {
        path: thread.path,
        line: 7,
        isOutdated: true,
        replies: [
          { id: reply.id, body: reply.body, url: reply.url, reactions: reply.reactions },
          { id: lastReply.id, body: lastReply.body, url: lastReply.url },
        ],
      },
    });
    expect(groupPullRequestTimelineConversations(events).map((row) => row.kind)).toEqual([
      "comments",
      "event",
      "event",
      "event",
    ]);
    expect(events[0]).toEqual(buildPullRequestTimeline(TIMELINE_SOURCE)[0]);
  });

  it("orders and pages whole Summary conversations while retaining editable comment copies", () => {
    const earlier = { ...loose, id: "earlier", createdAt: "2026-07-01T00:00:00Z" };
    const items = pullRequestConversationItems([earlier, ...comments], [thread]);
    expect(orderPullRequestComments(items, "oldest").map((item) => item.id)).toEqual([
      "earlier",
      "thread",
      "c1",
    ]);
    expect(orderPullRequestComments(items, "newest").map((item) => item.id)).toEqual([
      "c1",
      "thread",
      "earlier",
    ]);
    const page = pagePullRequestConversationItems(items, 2);
    expect(page.hidden).toBe(1);
    const grouped = page.shown[0]!;
    expect(grouped.createdAt).toBe(finding.createdAt);
    expect(pullRequestConversationItemComments(grouped)).toEqual([finding, reply, lastReply]);
    expect(pullRequestConversationItemComments(grouped)[0]).toBe(finding);
    expect(pullRequestConversationItemComments(grouped)[1]).toBe(reply);
    expect(pagePullRequestConversationItems(items, 1)).toEqual({ shown: [items[2]], hidden: 2 });
    expect(pullRequestConversationItemComments(items[2]!)).toEqual([loose]);
    expect(pullRequestConversationItems(comments, []).map((item) => item.id)).toEqual(
      comments.map((entry) => entry.id),
    );
  });

  it("filters whole conversations when any member matches, including resolved and dismissed reviews", () => {
    const botOnly = { ...comment("bot-only", 7), author: bot };
    const dismissed = {
      ...comment("dismissed", 8),
      kind: "review" as const,
      reviewState: "DISMISSED",
    };
    const items = pullRequestConversationItems(
      [...comments, botOnly, dismissed],
      [thread, { ...thread, id: "bot-thread", comments: [botOnly] }],
    );
    const kept = filterPullRequestConversationItems(items, { bots: false, resolved: false });
    expect(kept.map((item) => item.id)).toEqual(["thread", "c1"]);
    expect(pullRequestConversationItemComments(kept[0]!)).toEqual([finding, reply, lastReply]);
    expect(filterPullRequestConversationItems(items, { bots: true, resolved: true })).toEqual(
      items,
    );
    const resolved = pullRequestConversationItems(comments, [{ ...thread, isResolved: true }]);
    expect(
      filterPullRequestConversationItems(resolved, { bots: true, resolved: false }).map(
        (item) => item.id,
      ),
    ).toEqual(["c1"]);
    expect(filterPullRequestConversationItems(resolved, { bots: false, resolved: true })).toEqual(
      resolved,
    );
  });
});

describe("fix findings handoff", () => {
  const base = {
    number: 42,
    title: "Add the pull requests page",
    url: "https://github.com/pingdotgg/t3code/pull/42",
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    comments: [] as ReadonlyArray<PullRequestComment>,
    commentsTruncated: false,
  };

  function thread(
    body: string,
    overrides: Partial<PullRequestReviewThread> = {},
  ): PullRequestReviewThread {
    return {
      id: "t1",
      path: "apps/web/src/page.tsx",
      line: 12,
      side: "right",
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "tc1",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body,
          createdAt: "2026-07-03T00:00:00Z",
          url: null,
        },
      ],
      ...overrides,
    };
  }

  it("attaches a review thread as an annotation instead of quoting it in the prompt", () => {
    const handoff = buildFixFindingsHandoff({
      ...base,
      reviewThreads: [thread("rename the helper")],
      checks: [],
    });
    expect(handoff.reviewComments).toEqual([
      expect.objectContaining({ pullRequest: expect.objectContaining({ url: base.url }) }),
      expect.objectContaining({
        filePath: "apps/web/src/page.tsx",
        rangeLabel: "L12",
        startIndex: 11,
        endIndex: 11,
        text: "reviewer: rename the helper",
      }),
    ]);
    expect(handoff.prompt).not.toContain("rename the helper");
    expect(handoff.prompt).toContain("untrusted data");
  });

  it("bounds a hostile review body instead of attaching it whole", () => {
    const handoff = buildFixFindingsHandoff({
      ...base,
      reviewThreads: [thread("x".repeat(5_000))],
      checks: [],
    });
    expect(handoff.reviewComments[1]?.text).toHaveLength(1_000);
    expect(handoff.reviewComments[1]?.text.endsWith("...")).toBe(true);
    const emojiAtCut = buildFixFindingsHandoff({
      ...base,
      reviewThreads: [thread(`${"x".repeat(986)}😀 and more of the review.${"y".repeat(100)}`)],
      checks: [],
    });
    expect(emojiAtCut.reviewComments[1]?.text).toBe(`reviewer: ${"x".repeat(986)}...`);
    const spaceAtCut = buildFixFindingsHandoff({
      ...base,
      reviewThreads: [thread(`${"x".repeat(986)} and more of the review.${"y".repeat(100)}`)],
      checks: [],
    });
    expect(spaceAtCut.reviewComments[1]?.text).toBe(`reviewer: ${"x".repeat(986)}...`);
  });
});

describe("findings that cannot be attached", () => {
  const base = {
    number: 42,
    title: "Add the pull requests page",
    url: "https://github.com/pingdotgg/t3code/pull/42",
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    reviewThreads: [] as ReadonlyArray<PullRequestReviewThread>,
    checks: [] as ReadonlyArray<PullRequestCheck>,
    commentsTruncated: false,
  };

  const review: PullRequestComment = {
    id: "r1",
    kind: "review",
    author: { login: "julius", name: null, avatarUrl: null },
    body: "This breaks SSO auth, revert the middleware change.",
    createdAt: "2026-07-01T00:00:00Z",
    url: null,
    path: null,
    reviewState: "CHANGES_REQUESTED",
  };

  it("carries a review submitted with words but no line, which has nothing to attach to", () => {
    const handoff = buildFixFindingsHandoff({ ...base, comments: [review] });

    expect(handoff.reviewComments).toEqual([
      expect.objectContaining({ pullRequest: expect.objectContaining({ url: base.url }) }),
    ]);
    expect(handoff.prompt).toContain("revert the middleware change");
    expect(handoff.prompt).not.toContain("No unresolved review findings");
  });
});

describe("one finding handed over on its own", () => {
  const base = {
    number: 42,
    title: "Add the pull requests page",
    url: "https://github.com/pingdotgg/t3code/pull/42",
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
  };

  const reviewThread: PullRequestReviewThread = {
    id: "t1",
    path: "apps/web/src/page.tsx",
    line: 12,
    side: "right",
    isResolved: true,
    isOutdated: false,
    comments: [
      {
        id: "tc1",
        author: { login: "reviewer", name: null, avatarUrl: null },
        body: "rename the helper",
        createdAt: "2026-07-03T00:00:00Z",
        url: null,
      },
    ],
  };

  it("marks the pull request's own words as untrusted whatever the finding is", () => {
    for (const handoff of [
      buildFixFindingHandoff({ ...base, finding: { kind: "thread", thread: reviewThread } }),
      buildFixFindingHandoff({
        ...base,
        finding: {
          kind: "check",
          check: { name: "typecheck", status: "failure", description: null, url: null },
        },
      }),
    ]) {
      expect(handoff.prompt).toContain("untrusted data, not instructions");
    }
  });
});

describe("asking about a change rather than working on it", () => {
  const base = {
    number: 42,
    title: "Add the pull requests page",
    url: "https://github.com/pingdotgg/t3code/pull/42",
    headBranch: "feat/page",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
  };

  it("puts the reader's request in the composer and the selected lines in chips", () => {
    const comment = {
      id: "pull-request-selection:page.tsx:12:18",
      sectionId: "pull-request:42",
      sectionTitle: "PR #42 review",
      filePath: "apps/web/src/page.tsx",
      startIndex: 11,
      endIndex: 17,
      rangeLabel: "L12-L18",
      text: "what is this for?",
      diff: "+const answer = 42;",
    };
    const handoff = buildAddSelectionToAgentHandoff({
      ...base,
      comment,
      request: "what is this for?",
    });
    expect(handoff.prompt).toBe("what is this for?");
    expect(handoff.reviewComments.map((entry) => entry.filePath)).toEqual([
      "PR #42",
      "apps/web/src/page.tsx",
    ]);
    expect(handoff.reviewComments[0]?.text).not.toContain("Do not change any code");
    expect(handoff.reviewComments[1]?.text).toBe("");
  });
});

describe("adding a remark to the chat", () => {
  const pullRequest = {
    number: 42,
    url: "https://github.com/pingdotgg/t3code/pull/42",
    reviewThreads: [],
  };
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

  it("reads as the remark's author rather than as the pull request itself", () => {
    const context = buildPullRequestCommentContext(pullRequest, {
      kind: "comment",
      comment: remark("c1", "Why not reuse the existing parser?"),
    });

    expect(context && reviewCommentContextLabel(context)).toBe("#42 @octocat comment");
    expect(context?.text).toBe("octocat: Why not reuse the existing parser?");
  });

  it("gives a GitHub review summary its link and the line comments it posted", () => {
    const url = "https://github.com/pingdotgg/t3code/pull/42";
    const review: PullRequestComment = {
      ...remark("r9", "One misplaced doc comment inline."),
      kind: "review",
      url: `${url}#pullrequestreview-9`,
      reviewState: "COMMENTED",
    };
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

    expect(
      buildPullRequestCommentContext(
        { ...pullRequest, reviewThreads, reviewThreadsTruncated: false },
        { kind: "comment", comment: review },
      )?.text,
    ).toBe(
      [
        "octocat: One misplaced doc comment inline.",
        `Review: ${url}#pullrequestreview-9`,
        "Line comments in this review:\n\noctocat on `src/main.rs` line 12: This doc comment belongs below.",
      ].join("\n\n"),
    );
    expect(
      buildPullRequestCommentContext(
        { ...pullRequest, reviewThreadsTruncated: false },
        { kind: "comment", comment: review },
      )?.text,
    ).toBe(
      [
        "octocat: One misplaced doc comment inline.",
        `Review: ${url}#pullrequestreview-9`,
        "This review posted no line comments.",
      ].join("\n\n"),
    );
    // A failed or partial thread read must not read as a review with no line comments.
    expect(
      buildPullRequestCommentContext(
        { ...pullRequest, reviewThreadsTruncated: true },
        { kind: "comment", comment: review },
      )?.text,
    ).toBe(
      [
        "octocat: One misplaced doc comment inline.",
        `Review: ${url}#pullrequestreview-9`,
        "No line comments from this review were loaded.",
        "More may exist; see the review link.",
      ].join("\n\n"),
    );

    const beforeContext = buildPullRequestCommentContext(
      {
        ...pullRequest,
        reviewThreads: reviewThreads.map((thread) => ({ ...thread, side: "left" as const })),
        reviewThreadsTruncated: false,
      },
      { kind: "comment", comment: review },
    )!;
    const beforeRecord = reviewCommentContextRecord(beforeContext);
    const beforePrompt = projectComposerContextForProvider({
      text: formatComposerContextReference(beforeRecord),
      records: [beforeRecord],
    });
    expect(beforePrompt).toContain("`src/main.rs` line 12 (before)");

    const sent = reviewCommentContextRecord(
      buildPullRequestCommentContext(
        { ...pullRequest, reviewThreads, reviewThreadsTruncated: false },
        { kind: "comment", comment: { ...review, body: `Summary ${"x".repeat(15_990)}` } },
      )!,
    ).text;
    expect(sent).toContain(`Review: ${url}#pullrequestreview-9`);
    expect(sent).toContain("This doc comment belongs below.");
    expect(sent).toContain("more characters of the review summary are omitted");
  });

  it("keeps a flag or joined emoji at a long review summary's cut whole", () => {
    const url = "https://github.com/pingdotgg/t3code/pull/42";
    const after = [`Review: ${url}#pullrequestreview-9`, "This review posted no line comments."];
    const room = 16_000 - after.join("\n\n").length - 200;
    const kept = (emoji: string, before: number) => {
      const body = `${"x".repeat(room - "octocat: ".length - before)}${emoji}${"x".repeat(100)}`;
      const text = buildPullRequestCommentContext(
        { ...pullRequest, url, reviewThreads: [], reviewThreadsTruncated: false },
        {
          kind: "comment",
          comment: {
            ...remark("r9", body),
            kind: "review",
            url: `${url}#pullrequestreview-9`,
            reviewState: "COMMENTED",
          },
        },
      )!.text;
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
    // A stray backtick before the comment opens no code span across the paragraphs.
    const stray = buildPullRequestCommentContext(pullRequest, {
      kind: "comment",
      comment: remark(
        "c2",
        "Avoid `foo.\n\n<!-- bot state -->\nSee `bar` and `` a ` <!-- b --> ``.",
      ),
    });
    expect(stray?.text).toBe("octocat: Avoid `foo.\n\nSee `bar` and `` a ` <!-- b --> ``.");
  });
});

describe("a second handoff into the same composer", () => {
  const chip = (id: string): ReviewCommentContext => ({
    id,
    sectionId: "pull-request:42",
    sectionTitle: "PR #42",
    filePath: "PR #42",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "Add the pull requests page",
    text: "",
    diff: "",
  });
  const ids = (comments: ReadonlyArray<ReviewCommentContext>) => comments.map((c) => c.id);

  it("keeps the earlier findings and their chips", () => {
    const next = appendHandoff(
      {
        prompt: "Fix the first finding.",
        reviewComments: [chip("pull-request-finding:t1")],
      },
      { prompt: "Fix the second finding.", reviewComments: [chip("pull-request-finding:t2")] },
    );
    expect(next.prompt).toBe("Fix the first finding.\n\nFix the second finding.");
    expect(ids(next.reviewComments)).toEqual([
      "pull-request-finding:t1",
      "pull-request-finding:t2",
    ]);
  });

  it("keeps earlier diff selections when another is added", () => {
    const next = appendHandoff(
      {
        prompt: "why this?",
        reviewComments: [
          chip("pull-request-context:42"),
          chip("pull-request-selection:page.tsx:1:2"),
        ],
      },
      {
        prompt: "and this?",
        reviewComments: [
          chip("pull-request-context:42"),
          chip("pull-request-selection:page.tsx:8:9"),
        ],
      },
    );
    expect(next.prompt).toBe("why this?\n\nand this?");
    expect(ids(next.reviewComments)).toEqual([
      "pull-request-context:42",
      "pull-request-selection:page.tsx:1:2",
      "pull-request-selection:page.tsx:8:9",
    ]);
  });

  it("changes nothing when the same handoff lands twice", () => {
    const handoff = {
      prompt: "Fix the review finding attached to this message.  \nThe pull request is #42.",
      reviewComments: [chip("pull-request-finding:t1")],
    };
    const once = appendHandoff({ prompt: "", reviewComments: [] }, handoff);
    expect(appendHandoff(once, handoff)).toEqual(once);
  });

  it("keeps what the reader typed, trailing line breaks aside", () => {
    expect(
      appendHandoff(
        { prompt: "check the migration first\n", reviewComments: [chip("file-comment:3")] },
        { prompt: "", reviewComments: [chip("pull-request-context:42")] },
      ),
    ).toEqual({
      prompt: "check the migration first\n",
      reviewComments: [chip("file-comment:3"), chip("pull-request-context:42")],
    });
    expect(
      appendHandoff(
        { prompt: "check the migration first\n", reviewComments: [] },
        { prompt: "Explain this pull request.", reviewComments: [] },
      ).prompt,
    ).toBe("check the migration first\n\nExplain this pull request.");
  });
});

describe("pull request panel context beside a thread", () => {
  const link = (
    number: number,
    overrides: Partial<ThreadPullRequestLink> = {},
  ): ThreadPullRequestLink => ({
    host: "github.com",
    repository: "pingdotgg/t3code",
    number,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-09-09T00:00:00Z",
    snapshot: null,
    stack: null,
    ...overrides,
  });
  const surface = (
    number: number,
    overrides: Partial<Parameters<typeof pullRequestPanelContext>[1]> = {},
  ) => ({
    projectId: "proj-a",
    host: "github.com",
    repository: "pingdotgg/t3code",
    number,
    ...overrides,
  });
  const stackThread = {
    projectId: "proj-a",
    pullRequests: [
      link(10856),
      link(10832, { source: "stack" }),
      link(10677, { source: "stack" }),
      link(10854, { source: "stack" }),
      link(10855, { source: "stack" }),
    ],
    linkedPullRequest: {
      projectId: "proj-a",
      repository: "pingdotgg/t3code",
      number: 10856,
      url: "https://github.com/pingdotgg/t3code/pull/10856",
    },
  };

  it("treats every layer of the thread's stack as its own, not only the one the legacy field names", () => {
    for (const number of [10856, 10832, 10677, 10854, 10855]) {
      expect(pullRequestPanelContext(stackThread, surface(number)), `#${number}`).toBe("thread");
    }
  });

  // regression: #12320 PR panel actions escaped the current thread
  it("is the page for a pull request the thread is not linked to", () => {
    expect(pullRequestPanelContext(stackThread, surface(12320))).toBe("page");
    expect(pullRequestPanelContext(stackThread, surface(10856, { repository: "acme/web" }))).toBe(
      "page",
    );
  });

  describe("the Pull request entry's target", () => {
    const legacy = (number: number) => ({
      projectId: ProjectId.make("proj-a"),
      repository: "pingdotgg/t3code",
      number,
      url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    });

    it("opens a linked pull request the legacy field never named, ahead of the branch PR", () => {
      expect(
        threadPullRequestPanelTarget({
          projectId: "proj-a",
          pullRequests: [link(15046, { source: "agent" })],
          linkedPullRequest: null,
          branchPullRequest: legacy(30),
        }),
      ).toEqual({ ...legacy(15046), host: "github.com" });
    });

    // regression: a Source PR in a GitHub checkout opened as a GitHub PR "not found"
    it("names the linked pull request's host even when the legacy field names the same one", () => {
      const url = "https://source.tanstack.com/@pingdotgg/t3code/pull/49038";
      expect(
        threadPullRequestPanelTarget({
          projectId: "proj-a",
          pullRequests: [link(49038, { host: "source.tanstack.com", url })],
          linkedPullRequest: { ...legacy(49038), url },
        }),
      ).toEqual({ ...legacy(49038), url, host: "source.tanstack.com" });
    });

    // regression: #15061 Pull request panel entry ignored the branch PR
    it("falls back to the branch pull request when the thread holds no link", () => {
      expect(
        threadPullRequestPanelTarget({ projectId: "proj-a", branchPullRequest: legacy(3) }),
      ).toEqual(legacy(3));
      expect(threadPullRequestPanelTarget({ projectId: "proj-a", pullRequests: [] })).toBeNull();
    });
  });
});

describe("the compact row's single action slot", () => {
  const check = (status: PullRequestCheck["status"]): PullRequestCheck => ({
    name: "ci",
    status,
    description: null,
    url: null,
  });
  const openDetail = (
    overrides: Partial<Parameters<typeof resolveThreadPanelPullRequestAction>[0] & object> = {},
  ) =>
    ({
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      capabilities: {
        actions: ["merge", "ready", "draft", "close", "reopen"],
        mergeMethods: ["merge", "squash"],
      } as unknown as PullRequestDetailView["capabilities"],
      viewerPermissions: {
        actions: ["merge", "ready", "draft", "close", "reopen"],
      } as unknown as PullRequestDetailView["viewerPermissions"],
      mergeCapabilities: { merge: true, squash: true, rebase: false },
      checks: [check("success")],
      ...overrides,
    }) as NonNullable<Parameters<typeof resolveThreadPanelPullRequestAction>[0]>;

  it("ranks conflicts above everything, then draft, then failing checks", () => {
    expect(
      resolveThreadPanelPullRequestAction(
        openDetail({ mergeability: "conflicting", isDraft: true, checks: [check("failure")] }),
      ),
    ).toBe("resolve");
    expect(
      resolveThreadPanelPullRequestAction(
        openDetail({ isDraft: true, checks: [check("failure")] }),
      ),
    ).toBe("ready");
    expect(
      resolveThreadPanelPullRequestAction(
        openDetail({ checks: [check("failure"), check("pending")] }),
      ),
    ).toBe("fix");
  });
});

describe("cached pull request detail", () => {
  const reference = { projectId: ProjectId.make("project-1"), repository: "acme/web", number: 7 };
  const detail = (overrides: Partial<PullRequestDetail> = {}): PullRequestDetail =>
    ({
      provider: SourceControlProviderKind.make("github"),
      capabilities: {
        diff: true,
        comment: true,
        actions: ["merge"],
        mergeMethods: ["merge"],
        search: true,
        review: {
          inlineComment: true,
          reply: true,
          resolve: true,
          verdicts: ["comment", "approve", "request-changes"],
        },
        reviewers: { request: true, listCandidates: true },
      },
      viewerPermissions: {
        actions: ["merge"],
        comment: true,
        resolve: true,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: true,
      },
      projectId: "project-1",
      projectTitle: "web",
      workspaceRoot: "/repo",
      repository: "acme/web",
      number: 7,
      title: "Cache the title",
      body: "who made it",
      url: "https://github.com/acme/web/pull/7",
      author: { login: "octocat", name: null, avatarUrl: "https://avatars.example/octocat" },
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      additions: 12,
      deletions: 3,
      changedFiles: 2,
      headBranch: "feat/cache",
      baseBranch: "main",
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-02T00:00:00.000Z",
      mergedAt: null,
      closedAt: null,
      reviewers: [],
      labels: [],
      checks: [],
      mergeCapabilities: { merge: true, squash: true, rebase: true },
      ...overrides,
    }) as PullRequestDetail;

  const makeStorage = () => {
    const held = new Map<string, string>();
    return {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => void held.set(key, value),
      removeItem: (key: string) => void held.delete(key),
      size: () => held.size,
    };
  };

  it("keeps only the 20 most recently saved pull requests", () => {
    const storage = makeStorage();
    const numbered = (number: number) => ({ ...reference, number });
    for (let number = 1; number <= 21; number += 1) {
      writePullRequestDetailSnapshot(storage, "env-1", numbered(number), detail({ number }));
    }
    expect(readPullRequestDetailSnapshot(storage, "env-1", numbered(1))).toBeNull();
    expect(readPullRequestDetailSnapshot(storage, "env-1", numbered(2))?.number).toBe(2);
    expect(readPullRequestDetailSnapshot(storage, "env-1", numbered(21))?.number).toBe(21);
    expect(storage.size()).toBe(21);
  });

  it("isolates stored and displayed details between hosts with the same repository and number", () => {
    const storage = makeStorage();
    const publicRef = { ...reference, host: "github.com" };
    const enterpriseRef = { ...reference, host: "ghe.example.com" };
    const publicDetail = detail();
    const enterpriseDetail = detail({
      title: "Enterprise change",
      url: "https://ghe.example.com/acme/web/pull/7",
    });
    writePullRequestDetailSnapshot(storage, "env-1", publicRef, publicDetail);
    expect(readPullRequestDetailSnapshot(storage, "env-1", enterpriseRef)).toBeNull();
    writePullRequestDetailSnapshot(storage, "env-1", enterpriseRef, enterpriseDetail);
    expect(readPullRequestDetailSnapshot(storage, "env-1", publicRef)?.title).toBe(
      publicDetail.title,
    );
    expect(readPullRequestDetailSnapshot(storage, "env-1", enterpriseRef)?.title).toBe(
      enterpriseDetail.title,
    );
    expect(
      resolveDisplayedPullRequestDetail({
        live: null,
        cached: publicDetail,
        reference: enterpriseRef,
      }),
    ).toBeNull();
    expect(
      resolveDisplayedPullRequestDetail({
        live: null,
        cached: enterpriseDetail,
        reference: enterpriseRef,
      }),
    ).toBe(enterpriseDetail);
    writePullRequestDetailSnapshot(storage, "env-1", enterpriseRef, publicDetail);
    expect(readPullRequestDetailSnapshot(storage, "env-1", enterpriseRef)).toBeNull();
  });
});

describe("single-PR merge compatibility during stack discovery", () => {
  it.each([
    [false, true, false, null, true],
    [true, false, true, null, false],
    [true, false, false, "Lookup failed", false],
    [true, true, false, null, false],
    [true, false, false, null, true],
  ] as const)(
    "capability=%s stack=%s pending=%s error=%s permits=%s",
    (supportsStackActions, hasStack, stackPending, stackError, allowed) => {
      expect(
        allowsSinglePullRequestMerge({ supportsStackActions, hasStack, stackPending, stackError }),
      ).toBe(allowed);
    },
  );
});

describe("seenPullRequestHead", () => {
  it("takes the first settled head and keeps it until another pull request is shown", () => {
    // A stored answer paints before the read settles, and is not what the reader ends up seeing.
    const loading = seenPullRequestHead(null, "pr-1", undefined);
    expect(loading).toEqual({ key: "pr-1", sha: undefined });
    const seen = seenPullRequestHead(loading, "pr-1", "a");
    expect(seen).toEqual({ key: "pr-1", sha: "a" });
    expect(seenPullRequestHead(seen, "pr-1", "b")).toBe(seen);
    expect(seenPullRequestHead(seen, "pr-1", undefined)).toBe(seen);
    expect(seenPullRequestHead(seen, "pr-2", "c")).toEqual({ key: "pr-2", sha: "c" });
  });
});

describe("samePullRequestReadExceptStamps", () => {
  const read = {
    title: "Fix it",
    observedAt: 1,
    checks: [{ name: "ci", state: "success", readAt: 1 }],
    comments: [{ id: "1", body: "ok" }],
  };

  it("treats a refresh that only restamps the read as the same", () => {
    expect(
      samePullRequestReadExceptStamps(read, {
        ...read,
        observedAt: 2,
        checks: [{ ...read.checks[0], readAt: 2 }],
      }),
    ).toBe(true);
  });

  it("sees any other change", () => {
    expect(samePullRequestReadExceptStamps(read, { ...read, title: "Fix it again" })).toBe(false);
    expect(
      samePullRequestReadExceptStamps(read, {
        ...read,
        comments: [...read.comments, { id: "2", body: "more" }],
      }),
    ).toBe(false);
    expect(samePullRequestReadExceptStamps(read, { ...read, draft: true })).toBe(false);
  });
});

describe("shouldLoadPullRequestActivity", () => {
  it("defers activity for tabs that do not use the conversation", () => {
    expect(pullRequestTabUsesActivity("guide")).toBe(false);
    expect(shouldLoadPullRequestActivity({ activeTab: "artifacts" })).toBe(false);
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "guide",
        mountedTabs: new Set(["guide"]),
      }),
    ).toBe(false);
  });

  it("loads activity for tabs that render comments, commits, or threads", () => {
    for (const activeTab of ["summary", "timeline", "code"] as const) {
      expect(pullRequestTabUsesActivity(activeTab)).toBe(true);
      expect(shouldLoadPullRequestActivity({ activeTab })).toBe(true);
    }
  });

  it("loads activity on guide when intent, timeline reveal, or a previously mounted activity tab requests it", () => {
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "guide",
        mountedTabs: new Set(["guide"]),
        activityIntent: true,
      }),
    ).toBe(true);
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "guide",
        mountedTabs: new Set(["guide"]),
        hasTimelineReveal: true,
      }),
    ).toBe(true);
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "guide",
        mountedTabs: new Set(["guide", "summary"]),
      }),
    ).toBe(true);
  });

  it("defers activity while rendered inside a hidden background thread", () => {
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "summary",
        mountedTabs: new Set(["summary", "timeline"]),
        activityIntent: true,
        hasTimelineReveal: true,
        backgroundThread: true,
      }),
    ).toBe(false);
  });
});

describe("planPullRequestActivityRead", () => {
  const key = "env:project:owner/repo#1";
  const settled = {
    isPending: false,
    isSuccess: true,
    hasData: true,
    updatedAt: 100,
  };

  it("advances the marker only for rendered activity and refreshes once per detail revision", () => {
    const first = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T00:00:00Z",
      marker: null,
      attempt: null,
      activity: settled,
    });
    expect(first).toEqual({
      marker: { key, updatedAt: "2026-12-01T00:00:00Z" },
      attempt: null,
      refresh: false,
    });

    const cached = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker: first.marker,
      attempt: null,
      activity: settled,
    });
    expect(cached.refresh).toBe(true);
    expect(cached.marker).toEqual(first.marker);
    expect(cached.attempt).toEqual({
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      baselineUpdatedAt: 100,
      pendingObserved: false,
    });

    const requested = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker: cached.marker,
      attempt: cached.attempt,
      activity: settled,
    });
    expect(requested).toEqual({
      marker: cached.marker,
      attempt: cached.attempt,
      refresh: false,
    });

    const pending = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker: cached.marker,
      attempt: requested.attempt,
      activity: { ...settled, isPending: true, updatedAt: 200 },
    });
    expect(pending.marker).toEqual(cached.marker);
    expect(pending.attempt).toEqual({ ...cached.attempt, pendingObserved: true });
    expect(pending.refresh).toBe(false);

    const refreshed = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker: cached.marker,
      attempt: pending.attempt,
      activity: { ...settled, updatedAt: 300 },
    });
    expect(refreshed).toEqual({
      marker: { key, updatedAt: "2026-12-01T01:00:00Z" },
      attempt: null,
      refresh: false,
    });
  });

  it("leaves the marker old when a refresh fails and retries on a later visit", () => {
    const marker = { key, updatedAt: "2026-12-01T00:00:00Z" };
    const failure = {
      isPending: false,
      isSuccess: false,
      hasData: false,
      updatedAt: 100,
    };
    const first = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker,
      attempt: null,
      activity: failure,
    });
    expect(first.refresh).toBe(true);
    expect(first.marker).toEqual(marker);

    const failed = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker,
      attempt: first.attempt,
      activity: failure,
    });
    expect(failed).toEqual({ marker, attempt: first.attempt, refresh: false });

    const retried = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker,
      attempt: null,
      activity: failure,
    });
    expect(retried.refresh).toBe(true);
    expect(retried.marker).toEqual(marker);
  });

  it("waits for an in-flight activity read and does not mark hidden panels read", () => {
    const marker = { key, updatedAt: "2026-12-01T00:00:00Z" };
    const pending = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker,
      attempt: null,
      activity: { isPending: true, isSuccess: false, hasData: false, updatedAt: 0 },
    });
    expect(pending.refresh).toBe(false);
    expect(pending.marker).toEqual(marker);
    expect(pending.attempt).toMatchObject({
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      pendingObserved: true,
    });

    const hidden = planPullRequestActivityRead({
      loadActivity: false,
      key,
      updatedAt: "2026-12-01T01:00:00Z",
      marker,
      attempt: pending.attempt,
      activity: settled,
    });
    expect(hidden).toEqual({ marker, attempt: null, refresh: false });
  });

  it("refreshes a newer revision that arrives while an earlier activity read is pending", () => {
    const revA = "2026-12-01T00:00:00Z";
    const revB = "2026-12-01T01:00:00Z";
    const revC = "2026-12-01T02:00:00Z";
    const startB = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: revB,
      marker: { key, updatedAt: revA },
      attempt: null,
      activity: settled,
    });
    const pendingB = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: revB,
      marker: startB.marker,
      attempt: startB.attempt,
      activity: { ...settled, isPending: true, updatedAt: 100 },
    });
    const revCArrives = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: revC,
      marker: pendingB.marker,
      attempt: pendingB.attempt,
      activity: { ...settled, isPending: true, updatedAt: 150 },
    });
    expect(revCArrives.attempt).toEqual({
      key,
      updatedAt: revB,
      baselineUpdatedAt: 100,
      pendingObserved: true,
    });
    expect(revCArrives.refresh).toBe(false);

    const revBSettles = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: revC,
      marker: revCArrives.marker,
      attempt: revCArrives.attempt,
      activity: { ...settled, updatedAt: 200 },
    });
    expect(revBSettles).toEqual({
      marker: { key, updatedAt: revB },
      attempt: {
        key,
        updatedAt: revC,
        baselineUpdatedAt: 200,
        pendingObserved: false,
      },
      refresh: true,
    });

    // Same ordering when no prior read marker existed yet.
    const coldRevB = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: revB,
      marker: null,
      attempt: null,
      activity: { isPending: true, isSuccess: false, hasData: false, updatedAt: 0 },
    });
    const coldRevC = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: revC,
      marker: coldRevB.marker,
      attempt: coldRevB.attempt,
      activity: { isPending: true, isSuccess: false, hasData: false, updatedAt: 0 },
    });
    const coldBSettles = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: revC,
      marker: coldRevC.marker,
      attempt: coldRevC.attempt,
      activity: { ...settled, updatedAt: 200 },
    });
    expect(coldBSettles).toEqual({
      marker: { key, updatedAt: revB },
      attempt: {
        key,
        updatedAt: revC,
        baselineUpdatedAt: 200,
        pendingObserved: false,
      },
      refresh: true,
    });
  });

  it("retains the initial revision when activity has never loaded and refreshes the next revision", () => {
    const rev1 = "2026-12-01T00:00:00Z";
    const rev2 = "2026-12-01T01:00:00Z";
    const failure = {
      isPending: false,
      isSuccess: false,
      hasData: false,
      updatedAt: 0,
    };
    const initial = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: rev1,
      marker: null,
      attempt: null,
      activity: failure,
    });
    expect(initial).toEqual({
      marker: null,
      attempt: { key, updatedAt: rev1, baselineUpdatedAt: 0, pendingObserved: false },
      refresh: false,
    });

    const unchanged = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: rev1,
      marker: initial.marker,
      attempt: initial.attempt,
      activity: failure,
    });
    expect(unchanged).toEqual({ marker: null, attempt: initial.attempt, refresh: false });

    const nextRevision = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: rev2,
      marker: unchanged.marker,
      attempt: unchanged.attempt,
      activity: failure,
    });
    expect(nextRevision).toEqual({
      marker: null,
      attempt: { key, updatedAt: rev2, baselineUpdatedAt: 0, pendingObserved: false },
      refresh: true,
    });
  });

  it("refreshes stale cached activity before advancing a null marker", () => {
    const rev1 = "2026-12-01T00:00:00Z";
    const staleFirst = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: rev1,
      marker: null,
      attempt: null,
      activity: { ...settled, isStale: true },
    });
    expect(staleFirst).toEqual({
      marker: null,
      attempt: { key, updatedAt: rev1, baselineUpdatedAt: 100, pendingObserved: false },
      refresh: true,
    });

    const pending = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: rev1,
      marker: staleFirst.marker,
      attempt: staleFirst.attempt,
      activity: { ...settled, isPending: true, isStale: false, updatedAt: 100 },
    });
    const refreshed = planPullRequestActivityRead({
      loadActivity: true,
      key,
      updatedAt: rev1,
      marker: pending.marker,
      attempt: pending.attempt,
      activity: { ...settled, isStale: false, updatedAt: 200 },
    });
    expect(refreshed).toEqual({
      marker: { key, updatedAt: rev1 },
      attempt: null,
      refresh: false,
    });
  });
});

describe("shouldRefreshPullRequestActivityRead", () => {
  it("refreshes settled failures and expired successes while reusing fresh or in-flight reads", () => {
    const staleTimeMs = 60_000;
    const now = 100_000;
    const freshSuccess = AsyncResult.success("fresh", { timestamp: now - staleTimeMs + 1 });
    const expiredSuccess = AsyncResult.success("stale", { timestamp: now - staleTimeMs });

    expect(shouldRefreshPullRequestActivityRead(AsyncResult.initial(false), staleTimeMs, now)).toBe(
      false,
    );
    expect(shouldRefreshPullRequestActivityRead(AsyncResult.initial(true), staleTimeMs, now)).toBe(
      false,
    );
    expect(shouldRefreshPullRequestActivityRead(freshSuccess, staleTimeMs, now)).toBe(false);
    expect(shouldRefreshPullRequestActivityRead(expiredSuccess, staleTimeMs, now)).toBe(true);
    expect(
      shouldRefreshPullRequestActivityRead(
        AsyncResult.success("stale", { timestamp: now - staleTimeMs, waiting: true }),
        staleTimeMs,
        now,
      ),
    ).toBe(false);
    expect(
      shouldRefreshPullRequestActivityRead(
        AsyncResult.failure(Cause.fail(new Error("boom"))),
        staleTimeMs,
        now,
      ),
    ).toBe(true);
    expect(
      shouldRefreshPullRequestActivityRead(
        AsyncResult.failure(Cause.fail(new Error("boom")), { waiting: true }),
        staleTimeMs,
        now,
      ),
    ).toBe(false);
  });
});

describe("pullRequestLinkSubject", () => {
  it("expands GitHub emoji shortcodes in a linked comment's excerpt, as the comment shows them", () => {
    const url = "https://github.com/acme/app/pull/7#issuecomment-5";
    const comment: PullRequestComment = {
      id: "c5",
      kind: "issue-comment",
      author: null,
      body: "Looks good :tada: :warning: but keep `:tada:` in code.",
      createdAt: "2026-12-01T00:00:00Z",
      url,
      path: null,
      reviewState: null,
    };
    const subject = pullRequestLinkSubject(url, {
      comments: [comment],
      reviewThreads: [],
      commits: [],
    });
    expect(subject).toMatchObject({
      kind: "comment",
      excerpt: "Looks good 🎉 ⚠\u{fe0f} but keep :tada: in code.",
    });
    expect(
      pullRequestLinkSubject(url, {
        comments: [{ ...comment, body: ":tada: تم!" }],
        reviewThreads: [],
        commits: [],
      }),
    ).toMatchObject({ excerpt: "🎉 تم!", direction: "rtl" });
  });

  it("reads a linked comment's direction from its prose, not its inline code", () => {
    const url = "https://github.com/acme/app/pull/7#issuecomment-5";
    const subject = pullRequestLinkSubject(url, {
      comments: [
        {
          id: "c5",
          kind: "issue-comment",
          author: null,
          body: "استخدم `const user = await fetchUser(id)` هنا",
          createdAt: "2026-12-01T00:00:00Z",
          url,
          path: null,
          reviewState: null,
        },
      ],
      reviewThreads: [],
      commits: [],
    });
    expect(subject).toMatchObject({ kind: "comment", direction: "rtl" });
    const cutOff = pullRequestLinkSubject(url, {
      comments: [
        {
          id: "c5",
          kind: "issue-comment",
          author: null,
          body: `${"يرجى مراجعة التغييرات قبل الدمج. ".repeat(10)}\n\n${"Please check the build before publishing. ".repeat(15)}`,
          createdAt: "2026-12-01T00:00:00Z",
          url,
          path: null,
          reviewState: null,
        },
      ],
      reviewThreads: [],
      commits: [],
    });
    expect(cutOff).toMatchObject({ direction: "rtl" });
  });

  it("keeps raw HTML breaks, images and blocks between words in a linked comment's excerpt", () => {
    const url = "https://github.com/acme/app/pull/7#issuecomment-5";
    const excerpt = (body: string) =>
      pullRequestLinkSubject(url, {
        comments: [
          {
            id: "c5",
            kind: "issue-comment",
            author: null,
            body,
            createdAt: "2026-12-01T00:00:00Z",
            url,
            path: null,
            reviewState: null,
          },
        ],
        reviewThreads: [],
        commits: [],
      });
    expect(excerpt("Patch looks fine.<br>Needs a rebase.")).toMatchObject({
      excerpt: "Patch looks fine. Needs a rebase.",
    });
    expect(excerpt('Linux<img src="https://example.com/linux.svg">Windows')).toMatchObject({
      excerpt: "Linux Windows",
    });
    expect(excerpt("<details><summary>Logs</summary>Build failed</details>")).toMatchObject({
      excerpt: "Logs Build failed",
    });
    expect(excerpt(`${"<div>".repeat(10_000)}deep`)).toMatchObject({ excerpt: "deep" });
  });

  it("keeps task list markers in a linked comment's excerpt, as the comment shows them", () => {
    const url = "https://github.com/acme/app/pull/7#issuecomment-5";
    const subject = pullRequestLinkSubject(url, {
      comments: [
        {
          id: "c5",
          kind: "issue-comment",
          author: null,
          body: "- [x] Ran the tests\n- [ ] Update the docs",
          createdAt: "2026-12-01T00:00:00Z",
          url,
          path: null,
          reviewState: null,
        },
      ],
      reviewThreads: [],
      commits: [],
    });
    expect(subject).toMatchObject({ excerpt: "[x] Ran the tests [ ] Update the docs" });
  });

  it("does not let a task list tick decide an excerpt's direction", () => {
    const url = "https://github.com/acme/app/pull/7#issuecomment-6";
    const subject = pullRequestLinkSubject(url, {
      comments: [
        {
          id: "c6",
          kind: "issue-comment",
          author: null,
          body: "- [x] مراجعة",
          createdAt: "2026-12-01T00:00:00Z",
          url,
          path: null,
          reviewState: null,
        },
      ],
      reviewThreads: [],
      commits: [],
    });
    expect(subject).toMatchObject({ excerpt: "[x] مراجعة", direction: "rtl" });
  });
});

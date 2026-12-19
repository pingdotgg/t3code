import { assert, it } from "@effect/vitest";

import { type TimelineEvent, timelineRows } from "./PullRequestTimelineTab.ts";

const comment = (id: string, at: string): TimelineEvent => ({
  kind: "comment",
  key: id,
  at,
  comment: {
    id,
    kind: "issue-comment",
    author: null,
    body: id,
    createdAt: at,
    url: null,
    path: null,
    reviewState: null,
    canEdit: false,
  },
});

const groupKeys = (events: ReadonlyArray<TimelineEvent>, order: "newest" | "oldest") =>
  timelineRows(order === "newest" ? events.toReversed() : events, order).flatMap((row) =>
    row.kind === "comments" ? [row.key] : [],
  );

it.each(["newest", "oldest"] as const)(
  "a comment group keeps its key when a new comment joins it, %s first",
  (order) => {
    const before = [comment("c-1", "2026-11-26T00:10:00Z"), comment("c-2", "2026-11-26T00:11:00Z")];
    const after = [...before, comment("c-3", "2026-11-26T00:12:00Z")];
    assert.deepStrictEqual(groupKeys(after, order), groupKeys(before, order));
  },
);

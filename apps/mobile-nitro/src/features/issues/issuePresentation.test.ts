import { describe, expect, it } from "@effect/vitest";
import type { IssueComment, IssueEvent } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";

import { issueStatus, issueTimeline } from "./issuePresentation.ts";

const comment = (id: string, createdAt: string): IssueComment => ({
  id,
  author: null,
  body: id,
  createdAt,
  url: null,
});

const closed: IssueEvent = {
  id: "closed",
  kind: "closed",
  actor: null,
  createdAt: "2026-11-01T02:00:00Z",
  detail: null,
};

describe("issueTimeline", () => {
  it("interleaves events with comments and drops a comment two pages both carry", () => {
    const timeline = issueTimeline(
      { comments: [comment("b", "2026-11-01T03:00:00Z")], events: [closed] },
      mFallback,
      [comment("a", "2026-11-01T01:00:00Z"), comment("b", "2026-11-01T03:00:00Z")],
    );
    expect(
      timeline.map((entry) => (entry.kind === "comment" ? entry.comment.id : "event")),
    ).toEqual(["a", "event", "b"]);
  });
});

describe("issueStatus", () => {
  it("greys out closed issues that did not complete", () => {
    expect(issueStatus({ category: "open", name: "Open" }).tone).toBe("success");
    expect(issueStatus({ category: "closed", name: "Closed" })).toEqual({
      label: "Closed",
      icon: "slash.circle",
      tone: "muted",
    });
    expect(issueStatus({ category: "closed", name: "Done", closeReason: "completed" }).tone).toBe(
      "merged",
    );
    expect(
      issueStatus({ category: "closed", name: "Not planned", closeReason: "not_planned" }).tone,
    ).toBe("muted");
  });
});

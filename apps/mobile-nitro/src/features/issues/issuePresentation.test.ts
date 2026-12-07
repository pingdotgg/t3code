import { describe, expect, it } from "@effect/vitest";
import type { IssueComment, IssueEvent } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";

import { issueInspectorRevision, issueStatus, issueTimeline } from "./issuePresentation.ts";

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
  it("greys out an issue closed as not planned", () => {
    expect(issueStatus({ category: "open", name: "Open" }).tone).toBe("success");
    expect(issueStatus({ category: "closed", name: "Done", closeReason: "completed" }).tone).toBe(
      "merged",
    );
    expect(
      issueStatus({ category: "closed", name: "Not planned", closeReason: "not_planned" }).tone,
    ).toBe("muted");
  });
});

describe("issueInspectorRevision", () => {
  const actor = (login: string) => ({ login, name: null, avatarUrl: null });
  const detail = {
    displayKey: "#7",
    title: "Crash on launch",
    state: { category: "closed", name: "Closed", closeReason: "completed" },
    closedAt: "2026-11-01T02:00:00Z",
    labels: [{ name: "bug", color: "d73a4a" }],
    assignees: [actor("alice")],
    linkedPullRequests: [
      {
        repository: "o/r",
        number: 9,
        title: "Fix crash",
        url: "https://github.com/o/r/pull/9",
        state: "open",
        isDraft: true,
        closesIssue: true,
      },
    ],
  } as const;
  const access = {
    labels: true,
    assignees: true,
    states: [{ category: "open" as const, name: "Open" }],
  };
  const revision = issueInspectorRevision(detail, access, false);

  it("changes when the inspector would draw something else at the same counts", () => {
    expect(issueInspectorRevision({ ...detail }, { ...access }, false)).toBe(revision);
    const changes: ReadonlyArray<Parameters<typeof issueInspectorRevision>> = [
      [{ ...detail, title: "Crash on cold launch" }, access, false],
      [{ ...detail, labels: [{ name: "enhancement", color: "a2eeef" }] }, access, false],
      [{ ...detail, assignees: [actor("bob")] }, access, false],
      [{ ...detail, state: { ...detail.state, closeReason: "not_planned" } }, access, false],
      [
        {
          ...detail,
          linkedPullRequests: [
            { ...detail.linkedPullRequests[0], state: "merged", isDraft: false },
          ],
        },
        access,
        false,
      ],
      [detail, { labels: false, assignees: false, states: [] }, false],
      [detail, access, true],
    ];
    for (const args of changes) {
      expect(issueInspectorRevision(...args)).not.toBe(revision);
    }
  });
});

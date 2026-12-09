import type { IssueComment, IssueEvent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueActivity } from "./issueActivity.logic";

const ada = { login: "ada@acme.test", name: "Ada", avatarUrl: null };
const grace = { login: "grace@acme.test", name: "Grace", avatarUrl: null };

const event = (id: string, createdAt: string, actor = ada): IssueEvent => ({
  id,
  kind: "edited",
  actor,
  createdAt,
  detail: null,
  changes: [{ field: "Priority", previous: "3", value: "2" }],
});

const comment: IssueComment = {
  id: "c1",
  author: grace,
  body: "hi",
  createdAt: "2026-01-02T00:00:00.000Z",
  url: null,
};

describe("issueActivity", () => {
  it("merges one person's changes at one moment into one row, oldest first", () => {
    const items = issueActivity(
      [comment],
      [
        event("e3", "2026-01-03T00:00:00.000Z"),
        event("e1", "2026-01-01T00:00:00.000Z"),
        { ...event("e2", "2026-01-01T00:00:00.000Z"), kind: "renamed", detail: "New title" },
        event("e4", "2026-01-03T00:00:00.000Z", grace),
      ],
      "all",
    );
    expect(
      items.map((item) =>
        item.kind === "comment" ? item.comment.id : item.events.map((e) => e.id).join("+"),
      ),
    ).toEqual(["e1+e2", "c1", "e3", "e4"]);
  });

  it("merges one person's changes up to two minutes apart, but not across a comment", () => {
    const link = (id: string, createdAt: string, target: string, actor = ada): IssueEvent => ({
      id,
      kind: "edited",
      actor,
      createdAt,
      detail: null,
      changes: [{ field: "Child", value: target, link: true }],
    });
    const items = issueActivity(
      [{ ...comment, createdAt: "2026-01-01T00:10:00.000Z" }],
      [
        link("a", "2026-01-01T00:00:00.000Z", "#1"),
        link("b", "2026-01-01T00:01:30.000Z", "#2"),
        // Two minutes after the last, not the first: still the same run.
        link("c", "2026-01-01T00:03:30.000Z", "#3"),
        link("d", "2026-01-01T00:05:31.000Z", "#4"),
        link("e", "2026-01-01T00:05:40.000Z", "#5", grace),
        link("f", "2026-01-01T00:10:30.000Z", "#6"),
        link("g", "2026-01-01T00:09:00.000Z", "#7"),
      ],
      "all",
    );
    expect(
      items.map((item) =>
        item.kind === "comment"
          ? "comment"
          : [item.at, item.until, item.events.flatMap((e) => e.changes!.map((c) => c.value))],
      ),
    ).toEqual([
      ["2026-01-01T00:00:00.000Z", "2026-01-01T00:03:30.000Z", ["#1", "#2", "#3"]],
      ["2026-01-01T00:05:31.000Z", "2026-01-01T00:05:31.000Z", ["#4"]],
      ["2026-01-01T00:05:40.000Z", "2026-01-01T00:05:40.000Z", ["#5"]],
      ["2026-01-01T00:09:00.000Z", "2026-01-01T00:09:00.000Z", ["#7"]],
      "comment",
      ["2026-01-01T00:10:30.000Z", "2026-01-01T00:10:30.000Z", ["#6"]],
    ]);
  });

  it("reads a field changed twice in a run from its first value to its last", () => {
    const iteration = (id: string, at: string, previous: string, value: string): IssueEvent => ({
      ...event(id, at),
      changes: [{ field: "Iteration", previous, value }],
    });
    const [there] = issueActivity(
      [],
      [
        iteration("a", "2026-01-01T00:00:00.000Z", "Sprint 8", "Sprint 9"),
        iteration("b", "2026-01-01T00:01:00.000Z", "Sprint 9", "Sprint 10"),
      ],
      "changes",
    );
    expect(there?.kind === "events" && there.events.map((e) => e.changes)).toEqual([
      [{ field: "Iteration", previous: "Sprint 8", value: "Sprint 10" }],
    ]);
    // Moved and moved back: nothing to show.
    expect(
      issueActivity(
        [],
        [
          iteration("a", "2026-01-01T00:00:00.000Z", "Sprint 8", "Sprint 9"),
          iteration("b", "2026-01-01T00:01:00.000Z", "Sprint 9", "Sprint 8"),
        ],
        "changes",
      ),
    ).toEqual([]);
  });

  it("keeps only what the filter asks for", () => {
    const events = [event("e1", "2026-01-01T00:00:00.000Z")];
    expect(issueActivity([comment], events, "comments").map((item) => item.kind)).toEqual([
      "comment",
    ]);
    expect(issueActivity([comment], events, "changes").map((item) => item.kind)).toEqual([
      "events",
    ]);
  });
});

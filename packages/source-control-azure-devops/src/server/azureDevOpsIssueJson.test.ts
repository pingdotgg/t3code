import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { decodeUpdatesJson } from "./azureDevOpsIssueJson.ts";

const closed = new Set(["closed", "done"]);
const org = "https://dev.azure.com/acme/0000-project-guid/_apis/wit/workItems";
const ada = { displayName: "Ada Lovelace", uniqueName: "ada@acme.test" };
const grace = { displayName: "Grace Hopper", uniqueName: "grace@acme.test" };

/** Updates shaped as the `wit` updates resource answers them, trimmed to what matters. */
const UPDATES = {
  count: 6,
  value: [
    {
      id: 1,
      rev: 1,
      // When rev 1 was superseded, not when the item was made.
      revisedDate: "2026-11-30T07:08:28.187Z",
      revisedBy: ada,
      fields: {
        "System.CreatedBy": { newValue: ada },
        "System.CreatedDate": { newValue: "2026-11-23T09:20:44.6Z" },
        "System.ChangedDate": { newValue: "2026-11-23T09:20:44.6Z" },
        "System.State": { newValue: "New" },
        "System.Tags": { newValue: "web" },
        "System.AssignedTo": { newValue: ada },
        "System.IterationPath": { newValue: "Acme\\Sprint 8" },
        "System.Rev": { newValue: 1 },
      },
      relations: {
        added: [
          {
            rel: "System.LinkTypes.Hierarchy-Reverse",
            url: `${org}/1150`,
            attributes: { isLocked: false, name: "Parent" },
          },
        ],
      },
    },
    {
      id: 2,
      rev: 2,
      revisedDate: "2026-11-25T10:00:00Z",
      revisedBy: grace,
      fields: {
        "System.ChangedDate": {
          oldValue: "2026-11-23T09:20:44.6Z",
          newValue: "2026-11-24T05:13:09.48Z",
        },
        "System.IterationId": { oldValue: 17, newValue: 18 },
        "System.IterationLevel2": { oldValue: "Sprint 8", newValue: "Sprint 9" },
        "System.IterationPath": { oldValue: "Acme\\Sprint 8", newValue: "Acme\\Sprint 9" },
        "Microsoft.VSTS.Common.Priority": { oldValue: 3, newValue: 2 },
        "Microsoft.VSTS.Scheduling.StoryPoints": { newValue: 5.0 },
        "System.State": { oldValue: "New", newValue: "Active" },
        "System.Reason": { oldValue: "New", newValue: "Implementation started" },
        "System.Description": { oldValue: "<p>a</p>", newValue: "<p>b</p>" },
        "Microsoft.VSTS.Common.StackRank": { oldValue: 1999999391.0, newValue: 1062500000.0 },
        "WEF_0000_Kanban.Column": { oldValue: "To Do", newValue: "Doing" },
        "System.Watermark": { oldValue: 1, newValue: 2 },
      },
    },
    {
      // A link alone carries no fields; its revisedDate is when it was made.
      id: 3,
      rev: 2,
      revisedDate: "2026-11-26T08:00:00Z",
      revisedBy: grace,
      relations: {
        added: [
          {
            rel: "ArtifactLink",
            url: "vstfs:///Git/PullRequestId/p%2Frepo%2F1416",
            attributes: { name: "Pull Request" },
          },
          {
            rel: "System.LinkTypes.Hierarchy-Forward",
            url: `${org}/2024`,
            attributes: { name: "Child" },
          },
          { rel: "Hyperlink", url: "https://example.test", attributes: { name: "Hyperlink" } },
        ],
        removed: [
          {
            rel: "System.LinkTypes.Related",
            url: `${org}/926`,
            attributes: { name: "Related" },
          },
        ],
      },
    },
    {
      // A comment alone: already shown as a comment, so no change row.
      id: 4,
      rev: 3,
      revisedDate: "2026-11-27T08:00:00Z",
      revisedBy: ada,
      fields: {
        "System.ChangedDate": {
          oldValue: "2026-11-24T05:13:09.48Z",
          newValue: "2026-11-27T08:00:00Z",
        },
        "System.CommentCount": { oldValue: 0, newValue: 1 },
        "System.History": { newValue: "<div>Looks good</div>" },
        "System.Rev": { oldValue: 2, newValue: 3 },
      },
    },
    {
      // Bookkeeping only: a backlog reorder.
      id: 5,
      rev: 4,
      revisedDate: "2026-11-28T08:00:00Z",
      revisedBy: grace,
      fields: {
        "System.ChangedDate": {
          oldValue: "2026-11-27T08:00:00Z",
          newValue: "2026-11-28T08:00:00Z",
        },
        "Microsoft.VSTS.Common.StackRank": { oldValue: 1, newValue: 2 },
        "System.Parent": { oldValue: null, newValue: 47 },
      },
    },
    {
      // A board move, and text set to the same value it had.
      id: 6,
      rev: 5,
      revisedDate: "9999-01-01T00:00:00Z",
      revisedBy: grace,
      fields: {
        "System.ChangedDate": {
          oldValue: "2026-11-28T08:00:00Z",
          newValue: "2026-11-29T08:00:00Z",
        },
        "System.BoardColumn": { oldValue: "Dev In Progress", newValue: "Code Review" },
        "System.AreaPath": { oldValue: "Acme\\Web", newValue: "Acme\\Web" },
        "Microsoft.VSTS.Common.Severity": { oldValue: "3 - Medium", newValue: null },
      },
    },
  ],
};

function decode(value: unknown) {
  const result = decodeUpdatesJson(JSON.stringify(value), closed);
  if (Result.isFailure(result)) throw new Error("decode failed");
  return result.success;
}

describe("decodeUpdatesJson", () => {
  it("reads the creation as one event by its creator, dated when it was made", () => {
    const { events } = decode(UPDATES);
    const created = events.filter((event) => event.id.startsWith("update-1-"));
    expect(created).toEqual([
      {
        id: "update-1-0",
        kind: "created",
        actor: { login: "ada@acme.test", name: "Ada Lovelace", avatarUrl: null },
        createdAt: "2026-11-23T09:20:44.6Z",
        detail: "New",
      },
      // The links it was made with, at the same moment, so a surface shows them on one row.
      {
        id: "update-1-1",
        kind: "edited",
        actor: { login: "ada@acme.test", name: "Ada Lovelace", avatarUrl: null },
        createdAt: "2026-11-23T09:20:44.6Z",
        detail: null,
        changes: [{ field: "Parent", value: "#1150", link: true }],
      },
    ]);
  });

  it("keeps the typed events and lists every other meaningful field in one edited event", () => {
    const { events } = decode(UPDATES);
    const revision = events.filter((event) => event.id.startsWith("update-2-"));
    expect(revision.map((event) => [event.kind, event.detail, event.previous])).toEqual([
      ["state-changed", "Active", "New"],
      ["edited", null, undefined],
    ]);
    expect(revision.every((event) => event.createdAt === "2026-11-24T05:13:09.48Z")).toBe(true);
    expect(revision.every((event) => event.actor?.login === "grace@acme.test")).toBe(true);
    expect(revision[1]!.changes).toEqual([
      { field: "Reason", previous: "New", value: "Implementation started" },
      { field: "Iteration", previous: "Sprint 8", value: "Sprint 9" },
      { field: "Priority", previous: "3", value: "2" },
      { field: "Story Points", value: "5" },
      { field: "Description" },
    ]);
  });

  it("reads links added and removed, dated by the update that made them", () => {
    const { events } = decode(UPDATES);
    const links = events.filter((event) => event.id.startsWith("update-3-"));
    expect(links).toHaveLength(1);
    expect(links[0]!.createdAt).toBe("2026-11-26T08:00:00Z");
    expect(links[0]!.changes).toEqual([
      { field: "Pull request", value: "!1416", link: true },
      { field: "Child", value: "#2024", link: true },
      { field: "Related", previous: "#926", link: true },
    ]);
  });

  it("drops a revision that only commented or only kept the books", () => {
    const { events, count } = decode(UPDATES);
    expect(events.some((event) => event.id.startsWith("update-4-"))).toBe(false);
    expect(events.some((event) => event.id.startsWith("update-5-"))).toBe(false);
    // Paging counts every update the page held, shown or not.
    expect(count).toBe(6);
  });

  it("reports a board move and a cleared value, not a value that stayed the same", () => {
    const { events } = decode(UPDATES);
    const revision = events.filter((event) => event.id.startsWith("update-6-"));
    expect(revision.map((event) => event.changes)).toEqual([
      [
        { field: "Board column", previous: "Dev In Progress", value: "Code Review" },
        { field: "Severity", previous: "3 - Medium" },
      ],
    ]);
  });

  it("falls back to the reviser and the changed date for a creation without them", () => {
    const { events } = decode({
      value: [
        {
          id: 1,
          revisedDate: "2026-07-05T00:00:00Z",
          revisedBy: grace,
          fields: { "System.ChangedDate": { newValue: "2026-07-01T00:00:00Z" } },
        },
      ],
    });
    expect(
      events.map((event) => [event.kind, event.actor?.login, event.createdAt, event.detail]),
    ).toEqual([["created", "grace@acme.test", "2026-07-01T00:00:00Z", null]]);
  });
});

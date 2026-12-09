import { ThreadId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { EMPTY_LENS, needsYouLens, type ThreadListOrder } from "./threadListLens";
import {
  adoViewSearch,
  needsYouThreads,
  nextNeedsYouFilter,
  railBadge,
  railFocusItems,
  railMonogram,
  railNavItems,
  uniquePinnedViews,
} from "./persistentRail.logic";

const NOW = "2026-03-09T12:00:00.000Z";

function thread(id: string, overrides: ThreadFixtureOverrides = {}): SidebarThreadSummary {
  return makeThreadFixture({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    ...overrides,
  });
}

describe("railNavItems", () => {
  it("lists every destination in rail order when both trackers are supported", () => {
    expect(railNavItems({ issuesSupported: true, pullRequestsSupported: true })).toEqual([
      "work-items",
      "pull-requests",
      "usage",
      "settings",
    ]);
  });

  it("hides Work items and Pull requests when unsupported", () => {
    expect(railNavItems({ issuesSupported: false, pullRequestsSupported: true })).toEqual([
      "pull-requests",
      "usage",
      "settings",
    ]);
    expect(railNavItems({ issuesSupported: true, pullRequestsSupported: false })).toEqual([
      "work-items",
      "usage",
      "settings",
    ]);
  });

  it("leaves out entries hidden in Settings, but never Settings itself", () => {
    expect(
      railNavItems({
        issuesSupported: true,
        pullRequestsSupported: true,
        hiddenEntries: ["issues", "usage"],
      }),
    ).toEqual(["pull-requests", "settings"]);
  });
});

describe("nextNeedsYouFilter", () => {
  const none = { ...EMPTY_LENS, viewId: null };
  const bare = (filter: "blocked" | "done", order: ThreadListOrder = "manual") => ({
    ...needsYouLens(filter, order),
    viewId: null,
  });

  it("applies a filter that is not active", () => {
    expect(nextNeedsYouFilter(none, bare("blocked"))).toEqual(bare("blocked"));
  });

  it("clears the filter when its active button is pressed again, keeping the list's order", () => {
    expect(nextNeedsYouFilter(bare("blocked"), bare("blocked"))).toEqual(none);
    expect(nextNeedsYouFilter(bare("blocked", "created"), bare("blocked", "created"))).toEqual({
      ...none,
      order: "created",
    });
  });

  it("switches between filters without clearing", () => {
    expect(nextNeedsYouFilter(bare("blocked"), bare("done"))).toEqual(bare("done"));
  });

  it("treats a view and the bare filter it uses as different choices", () => {
    const fromView = { ...needsYouLens("blocked"), order: "created" as const, viewId: "v1" };
    expect(nextNeedsYouFilter(fromView, bare("blocked"))).toEqual(bare("blocked"));
    // Clearing a view also drops the order it brought.
    expect(nextNeedsYouFilter(fromView, fromView)).toEqual(none);
  });

  it("treats a lens of more than the button's statuses as a different choice", () => {
    const wider = { ...EMPTY_LENS, statuses: ["blocked", "working"] as const, viewId: null };
    expect(nextNeedsYouFilter(wider, bare("blocked"))).toEqual(bare("blocked"));
  });
});

describe("needsYouThreads", () => {
  it("drops archived threads, side chats, workflow steps, settled and snoozed threads", () => {
    const kept = thread("kept");
    const subagent = thread("subagent", {
      lineage: {
        rootThreadId: ThreadId.make("kept"),
        parentThreadId: ThreadId.make("kept"),
        relationshipToParent: "subagent",
      },
    });
    const threads = [
      kept,
      subagent,
      { ...thread("archived"), archivedAt: NOW },
      { ...thread("side"), lineage: { ...kept.lineage, sideChat: true } },
      { ...thread("step"), lineage: { ...kept.lineage, workflowStep: true } },
      { ...thread("settled"), settledOverride: "settled" as const },
      { ...thread("snoozed"), snoozedUntil: "2026-03-10T00:00:00.000Z" },
    ];
    expect(needsYouThreads(threads, {}, NOW).map((candidate) => candidate.id)).toEqual([
      "kept",
      "subagent",
    ]);
  });

  it("keeps a thread whose snooze already ended", () => {
    const woke = { ...thread("woke"), snoozedUntil: "2026-03-09T11:00:00.000Z" };
    expect(needsYouThreads([woke], {}, NOW).map((candidate) => candidate.id)).toEqual(["woke"]);
  });

  it("uses the local visit watermark when the server has none", () => {
    const local = thread("local");
    const { lastVisitedAt: _omitted, ...withoutServerVisit } = local;
    const key = `${local.environmentId}:${local.id}`;
    const [candidate] = needsYouThreads([withoutServerVisit], { [key]: NOW }, NOW);
    expect(candidate?.lastVisitedAt).toBe(NOW);
  });

  it("prefers the server visit over the local watermark", () => {
    const server = { ...thread("server"), lastVisitedAt: "2026-03-08T00:00:00.000Z" };
    const key = `${server.environmentId}:${server.id}`;
    const [candidate] = needsYouThreads([server], { [key]: NOW }, NOW);
    expect(candidate?.lastVisitedAt).toBe("2026-03-08T00:00:00.000Z");
  });
});

describe("uniquePinnedViews", () => {
  const view = (id: string, name = id) => ({
    id,
    name,
    kind: "threads" as const,
    filter: "blocked" as const,
  });

  it("returns pinned views in pin order", () => {
    expect(uniquePinnedViews([view("a"), view("b")], ["b", "a"]).map((v) => v.id)).toEqual([
      "b",
      "a",
    ]);
  });

  it("keeps the first of duplicated view ids and pins each id once", () => {
    const pinned = uniquePinnedViews([view("a", "first"), view("a", "second")], ["a", "a"]);
    expect(pinned).toEqual([view("a", "first")]);
  });

  it("skips pins whose view no longer exists", () => {
    expect(uniquePinnedViews([view("a")], ["gone", "a"]).map((v) => v.id)).toEqual(["a"]);
  });
});

describe("adoViewSearch", () => {
  const saved = [
    {
      id: "ado-1",
      name: "Sprint",
      preferences: { who: "assigned" as const, status: "open" as const, q: "login" },
    },
  ];

  it("opens Azure DevOps with the saved view's preferences", () => {
    expect(adoViewSearch(saved, "ado-1")).toEqual(
      expect.objectContaining({
        who: "assigned",
        status: "open",
        q: "login",
        host: "dev.azure.com",
      }),
    );
  });

  it("keeps a host the saved view names", () => {
    const onPrem = [{ ...saved[0]!, preferences: { ...saved[0]!.preferences, host: "ado.corp" } }];
    expect(adoViewSearch(onPrem, "ado-1")?.host).toBe("ado.corp");
  });

  it("returns null for a missing or stale saved view", () => {
    expect(adoViewSearch(saved, "gone")).toBeNull();
    expect(adoViewSearch(saved, undefined)).toBeNull();
  });
});

describe("railFocusItems", () => {
  it("shows My sprint and Daily for a sprint project with issues", () => {
    expect(railFocusItems({ hasSprintProject: true, issuesSupported: true })).toEqual([
      "my-sprint",
      "daily",
    ]);
  });

  it("hides them without a sprint project, without issues, or with Work items hidden", () => {
    expect(railFocusItems({ hasSprintProject: false, issuesSupported: true })).toEqual([]);
    expect(railFocusItems({ hasSprintProject: true, issuesSupported: false })).toEqual([]);
    expect(
      railFocusItems({ hasSprintProject: true, issuesSupported: true, hiddenEntries: ["issues"] }),
    ).toEqual([]);
    expect(
      railFocusItems({ hasSprintProject: true, issuesSupported: true, hiddenEntries: ["usage"] }),
    ).toHaveLength(2);
  });
});

describe("railMonogram", () => {
  it("takes the first letters of the first two words", () => {
    expect(railMonogram("Raj' Active items")).toBe("RA");
    expect(railMonogram("sprint")).toBe("S");
    expect(railMonogram("  ")).toBe("?");
    expect(railMonogram("été 9")).toBe("É9");
  });
});

describe("railBadge", () => {
  it("shows nothing for zero and caps at 99+", () => {
    expect(railBadge(0)).toBeNull();
    expect(railBadge(7)).toBe("7");
    expect(railBadge(100)).toBe("99+");
  });
});

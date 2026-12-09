import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import type { BoardColumnKind } from "../issue/issueBoard.logic";
import type { SprintLane } from "./mySprint.logic";
import { todayGroups, type TodayEntry } from "./todayStrip.logic";

const NOW = Date.parse("2026-03-20T12:00:00.000Z");
const DAY = 86_400_000;
const env = EnvironmentId.make("env-1");
const project = { environmentId: env, projectId: ProjectId.make("web") };

function entry(key: string, extra: Partial<TodayEntry> = {}): TodayEntry {
  return {
    tracker: IssueTrackerKind.make("azure-devops"),
    host: "dev.azure.com",
    scope: "acme/Vantage",
    key,
    state: { name: "Active", category: "open" },
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: new Date(NOW - DAY).toISOString(),
    ...extra,
  };
}

function lane(
  kind: BoardColumnKind,
  items: ReadonlyArray<TodayEntry>,
  name: string = kind,
): SprintLane<TodayEntry> {
  return {
    column: { key: name, name, kind },
    tone: "neutral",
    items: items.map((item) => ({ item, byState: false })),
  };
}

function thread(id: string, overrides: ThreadFixtureOverrides = {}): SidebarThreadSummary {
  return makeThreadFixture({
    environmentId: env,
    id: ThreadId.make(id),
    projectId: ProjectId.make("web"),
    ...overrides,
  });
}

const running = {
  runtime: {
    status: "running",
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-20T11:00:00.000Z",
  },
} as unknown as ThreadFixtureOverrides;

function linkTo(key: string): ThreadFixtureOverrides {
  return {
    issues: [
      {
        tracker: IssueTrackerKind.make("azure-devops"),
        host: "dev.azure.com",
        scope: "acme/vantage",
        key,
        projectId: ProjectId.make("web"),
        url: `https://dev.azure.com/acme/Vantage/_workitems/edit/${key}`,
        source: "manual",
        linkedAt: "2026-03-10T00:00:00.000Z",
        displayKey: `#${key}`,
        title: "Linked",
      },
    ],
  } as unknown as ThreadFixtureOverrides;
}

const keys = (chips: ReadonlyArray<{ readonly item: TodayEntry }>) =>
  chips.map((chip) => chip.item.key);

const groupsOf = (
  lanes: ReadonlyArray<SprintLane<TodayEntry>>,
  threads: ReadonlyArray<SidebarThreadSummary> = [],
) => todayGroups({ lanes, threads, localLastVisitedAtByKey: {}, now: NOW, project });

describe("todayGroups", () => {
  it("is empty for no items and no threads", () => {
    const groups = groupsOf([]);
    expect(groups.empty).toBe(true);
    expect(groups.now.count).toBe(0);
    expect(groups.waiting.count).toBe(0);
    expect(groups.next.count).toBe(0);
    expect(groups.stale.count).toBe(0);
  });

  it("groups in-progress items as now and incoming items as next up, leaving outgoing out", () => {
    const groups = groupsOf([
      lane("incoming", [entry("1")]),
      lane("in-progress", [entry("2")]),
      lane("outgoing", [entry("3")]),
    ]);
    expect(keys(groups.now.chips)).toEqual(["2"]);
    expect(keys(groups.next.chips)).toEqual(["1"]);
    expect(groups.stale.count).toBe(0);
    expect(groups.empty).toBe(false);
  });

  it("counts every item but shows at most three chips", () => {
    const five = ["1", "2", "3", "4", "5"].map((key) => entry(key));
    const groups = groupsOf([lane("incoming", five), lane("in-progress", five)]);
    expect(groups.next.count).toBe(5);
    expect(groups.next.chips).toHaveLength(3);
    expect(groups.now.count).toBe(5);
    expect(groups.now.chips).toHaveLength(3);
  });

  it("orders next up by priority across incoming columns, unprioritised last", () => {
    const groups = groupsOf([
      lane("incoming", [entry("none"), entry("p3", { priority: 3 })], "New"),
      lane("incoming", [entry("p2", { priority: 2 }), entry("p1", { priority: 1 })], "To Do"),
    ]);
    expect(keys(groups.next.chips)).toEqual(["p1", "p2", "p3"]);
    expect(groups.next.count).toBe(4);
  });

  it("calls an in-progress item stale from seven days without a change", () => {
    const groups = groupsOf([
      lane("in-progress", [
        entry("six", { updatedAt: new Date(NOW - 6 * DAY - 1000).toISOString() }),
        entry("seven", { updatedAt: new Date(NOW - 7 * DAY).toISOString() }),
        entry("ten", { updatedAt: new Date(NOW - 10 * DAY).toISOString() }),
      ]),
      lane("incoming", [entry("old", { updatedAt: new Date(NOW - 30 * DAY).toISOString() })]),
    ]);
    expect(keys(groups.stale.chips)).toEqual(["ten", "seven"]);
    expect(groups.stale.chips.map((chip) => chip.idle)).toEqual([10, 7]);
    expect(groups.now.count).toBe(3);
  });

  it("marks an item running while a thread linked to it is at work", () => {
    const groups = groupsOf(
      [lane("in-progress", [entry("1"), entry("2")])],
      [thread("t-run", { ...running, ...linkTo("1") }), thread("t-idle", linkTo("2"))],
    );
    expect(groups.now.chips.map((chip) => [chip.item.key, chip.running])).toEqual([
      ["1", true],
      ["2", false],
    ]);
  });

  it("marks an item running from a linked thread in another project too", () => {
    const sibling = makeThreadFixture({
      environmentId: env,
      id: ThreadId.make("t-api"),
      projectId: ProjectId.make("api"),
      ...running,
      ...linkTo("1"),
    });
    const groups = groupsOf([lane("in-progress", [entry("1")])], [sibling]);
    expect(groups.now.chips[0]?.running).toBe(true);
  });

  it("lists this project's threads that need the user, a waiting chain once", () => {
    const parent = thread("parent", { hasPendingApprovals: true });
    const child = thread("child", {
      hasPendingApprovals: true,
      lineage: {
        rootThreadId: ThreadId.make("parent"),
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
    });
    const elsewhere = makeThreadFixture({
      environmentId: env,
      id: ThreadId.make("other"),
      projectId: ProjectId.make("api"),
      hasPendingApprovals: true,
    });
    const archived = thread("archived", {
      hasPendingApprovals: true,
      archivedAt: "2026-03-19T00:00:00.000Z",
    });
    const quiet = thread("quiet");
    const groups = groupsOf([], [parent, child, elsewhere, archived, quiet]);
    expect(groups.waiting.count).toBe(1);
    expect(groups.waiting.chips.map((chip) => chip.id)).toEqual(["parent"]);
    expect(groups.empty).toBe(false);
  });
});

describe("todayGroups counts", () => {
  it("counts every entry past the chip limit, and names them all when asked", () => {
    const items = ["1", "2", "3", "4", "5"].map((key) => entry(key));
    const limited = groupsOf([lane("incoming", items)]);
    expect(limited.next.count).toBe(5);
    expect(limited.next.chips).toHaveLength(3);
    const all = todayGroups({
      lanes: [lane("incoming", items)],
      threads: [],
      localLastVisitedAtByKey: {},
      now: NOW,
      project,
      limit: Number.POSITIVE_INFINITY,
    });
    expect(all.next.chips).toHaveLength(5);
  });
});

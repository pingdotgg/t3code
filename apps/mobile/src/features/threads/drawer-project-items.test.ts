import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { HomeProjectScope } from "../home/homeThreadList";
import type { ThreadListV2ListItem, ThreadListV2ThreadListItem } from "./threadListV2";
import { makeThreadShellFixture } from "../../test-fixtures";
import {
  chronologicalDrawerItems,
  drawerDateBucket,
  drawerListOptions,
  drawerProjectItems,
  showDrawerProjectGroups,
} from "./drawer-project-items";

const environmentId = EnvironmentId.make("env");
const project = (key: string, refs: string[], pinned = false): HomeProjectScope =>
  ({
    key,
    title: key,
    pinned,
    projectRefs: refs.map((ref) => ({ environmentId, projectId: ProjectId.make(ref) })),
  }) as unknown as HomeProjectScope;
const thread = (
  key: string,
  projectId: string,
  updatedAt = "2026-12-05T12:00:00.000Z",
  pinned = false,
) =>
  ({
    type: "v2-thread",
    key,
    item: {
      pinned,
      thread: makeThreadShellFixture({
        environmentId,
        projectId: ProjectId.make(projectId),
        updatedAt,
      }),
    },
  }) as ThreadListV2ListItem;
const pending = (key: string, projectId: string): ThreadListV2ListItem =>
  ({
    type: "v2-pending",
    key,
    pendingTask: { environmentId, projectId: ProjectId.make(projectId) },
  }) as ThreadListV2ListItem;

describe("drawer project groups", () => {
  it("hides project copies for non-empty search queries", () => {
    expect(showDrawerProjectGroups(true, "review")).toBe(false);
    expect(showDrawerProjectGroups(true, "  ")).toBe(true);
    expect(showDrawerProjectGroups(false, "")).toBe(false);
  });

  it("searches all environments and projects while leaving the saved filters intact", () => {
    const saved = {
      selectedEnvironmentId: environmentId,
      selectedProjectKey: "specific-project",
      projectSortOrder: "updated_at" as const,
      projectGroupingMode: "repository" as const,
    };
    const drawer = drawerListOptions(saved, true);
    expect(drawer).toEqual({
      ...saved,
      selectedEnvironmentId: null,
      selectedProjectKey: null,
    });
    expect(saved.selectedEnvironmentId).toBe(environmentId);
    expect(saved.selectedProjectKey).toBe("specific-project");
    expect(drawerListOptions(saved, false)).toBe(saved);
  });

  it("shows collapsed project headings without rendering their threads", () => {
    const rows = drawerProjectItems([project("project", ["a"])], [thread("chat", "a")], new Set());
    expect(rows.map((row) => row.type)).toEqual(["drawer-section-label", "drawer-project"]);
    expect(rows[1]).toMatchObject({ title: "project", expanded: false, count: 1 });
  });

  it("expands matching chats and drafts as stable list rows for grouped project roots", () => {
    const rows = drawerProjectItems(
      [project("group", ["a", "b"]), project("other", ["c"])],
      [thread("chat-a", "a"), pending("draft-b", "b"), thread("chat-c", "c")],
      new Set(["group"]),
    );
    expect(rows.map((row) => row.type)).toEqual([
      "drawer-section-label",
      "drawer-project",
      "drawer-project-thread",
      "drawer-project-thread",
      "drawer-project",
    ]);
    expect(rows[2]).toMatchObject({
      key: "drawer-project-thread:group:draft-b",
      item: { key: "draft-b" },
    });
    expect(rows[3]).toMatchObject({
      key: "drawer-project-thread:group:chat-a",
      item: { key: "chat-a" },
    });
    expect(rows[4]).toMatchObject({ title: "other", expanded: false, count: 1 });
  });

  it("sorts project chats with drafts first, then newest activity first", () => {
    const rows = drawerProjectItems(
      [project("halo", ["a"])],
      [
        thread("active-older", "a", "2026-12-05T10:00:00.000Z"),
        thread("active-middle", "a", "2026-12-05T11:00:00.000Z"),
        thread("working-newest", "a", "2026-12-05T12:50:00.000Z"),
        pending("draft-new", "a"),
      ],
      new Set(["halo"]),
    );
    expect(
      rows.flatMap((row) => (row.type === "drawer-project-thread" ? [row.item.key] : [])),
    ).toEqual(["draft-new", "working-newest", "active-middle", "active-older"]);
  });

  it("lists pinned chats in pin order under Pinned, ahead of pinned projects, outside their folders", () => {
    const rows = drawerProjectItems(
      [project("halo", ["a"]), project("other", ["b"], true)],
      [
        thread("pinned-first", "a", "2026-12-01T10:00:00.000Z", true),
        thread("pinned-second", "b", "2026-12-05T10:00:00.000Z", true),
        thread("chat", "a"),
      ],
      new Set(["halo"]),
    );
    expect(
      rows.map((row) => (row.type === "drawer-section-label" ? row.section : row.key)),
    ).toEqual([
      "pinned",
      "drawer-chrono:pinned-first",
      "drawer-chrono:pinned-second",
      "drawer-project:other",
      "projects",
      "drawer-project:halo",
      "drawer-project-thread:halo:chat",
    ]);
    expect(rows.find((row) => row.key === "drawer-project:halo")).toMatchObject({ count: 1 });
  });

  it("shows an empty placeholder row when an expanded project has no chats", () => {
    const rows = drawerProjectItems([project("empty", ["a"])], [], new Set(["empty"]));
    expect(rows.map((row) => row.type)).toEqual([
      "drawer-section-label",
      "drawer-project",
      "drawer-project-empty",
    ]);
  });

  it("shows five chats per open project with a row to reveal the rest", () => {
    const chats = Array.from({ length: 8 }, (_, index) => thread(`chat-${index}`, "a"));
    const keys = (rows: ReturnType<typeof drawerProjectItems>) =>
      rows.flatMap((row) => (row.type === "drawer-project-thread" ? [row.item.key] : []));
    const capped = drawerProjectItems([project("p", ["a"])], chats, new Set(["p"]));
    expect(keys(capped)).toEqual(["chat-0", "chat-1", "chat-2", "chat-3", "chat-4"]);
    expect(capped.at(-1)).toMatchObject({
      type: "drawer-project-more",
      projectKey: "p",
      hiddenCount: 3,
      showingAll: false,
    });

    const all = drawerProjectItems([project("p", ["a"])], chats, new Set(["p"]), new Set(["p"]));
    expect(keys(all)).toHaveLength(8);
    expect(all.at(-1)).toMatchObject({ type: "drawer-project-more", showingAll: true });
  });

  it("keeps the open chat visible past the limit and adds no row at five or fewer", () => {
    const chats = Array.from({ length: 7 }, (_, index) => thread(`chat-${index}`, "a"));
    const rows = drawerProjectItems(
      [project("p", ["a"])],
      chats,
      new Set(["p"]),
      new Set(),
      (item) => item.key === "chat-6",
    );
    expect(
      rows.flatMap((row) => (row.type === "drawer-project-thread" ? [row.item.key] : [])),
    ).toEqual(["chat-0", "chat-1", "chat-2", "chat-3", "chat-4", "chat-6"]);
    expect(rows.at(-1)).toMatchObject({ type: "drawer-project-more", hiddenCount: 1 });

    const few = drawerProjectItems([project("p", ["a"])], chats.slice(0, 5), new Set(["p"]));
    expect(few.some((row) => row.type === "drawer-project-more")).toBe(false);
  });

  it("does not create project sections when no projects are present", () => {
    expect(drawerProjectItems([], [thread("chat", "a")], new Set())).toEqual([]);
  });

  it("lists pinned projects under their own heading ahead of the rest", () => {
    const rows = drawerProjectItems(
      [project("pinned", ["a"], true), project("other", ["b"])],
      [],
      new Set(),
    );
    expect(
      rows.map((row) => (row.type === "drawer-section-label" ? row.section : row.key)),
    ).toEqual(["pinned", "drawer-project:pinned", "projects", "drawer-project:other"]);
  });

  it("shows only scratch chats in Standalone and keeps completed project chats in History", () => {
    const scratch = {
      ...project("scratch", ["scratch"]),
      representative: { isScratch: true },
    } as HomeProjectScope;
    const done = thread("done", "a") as ThreadListV2ThreadListItem;
    const historyRow = { ...done, item: { ...done.item, variant: "slim" as const } };
    const items = [thread("project-chat", "a"), thread("standalone-chat", "scratch"), historyRow];
    const history = {
      counts: new Map([["project", 2]]),
      expandedKey: "project",
      rows: [historyRow],
      state: undefined,
    };
    const projects = [project("project", ["a"]), scratch];
    const rows = drawerProjectItems(
      projects,
      items,
      new Set(["project"]),
      new Set(),
      undefined,
      history,
    );
    expect(rows.map((row) => row.key)).toEqual([
      "drawer-section:projects",
      "drawer-project:project",
      "drawer-project-thread:project:project-chat",
      "drawer-history:project",
      "drawer-project-thread:project:done",
      "drawer-history-more:project",
      "drawer-section:standalone",
      "drawer-chrono:standalone-chat",
    ]);
    const moved = drawerProjectItems(
      projects,
      [thread("standalone-chat", "a")],
      new Set(["project"]),
    );
    expect(moved.map((row) => row.key)).toEqual([
      "drawer-section:projects",
      "drawer-project:project",
      "drawer-project-thread:project:standalone-chat",
    ]);
    const olderOnly = drawerProjectItems(projects, [], new Set(["project"]), new Set(), undefined, {
      ...history,
      expandedKey: null,
      rows: [],
    });
    expect(olderOnly.at(-1)).toMatchObject({ type: "drawer-history", count: 2, expanded: false });
  });

  it("moves a read result from Priority to its activity date without duplicating or rekeying it", () => {
    const now = new Date(2026, 11, 5, 18);
    const yesterday = new Date(2026, 11, 4, 16).toISOString();
    const today = new Date(2026, 11, 5, 10).toISOString();
    const result = makeThreadShellFixture({
      id: ThreadId.make("result"),
      environmentId,
      lastVisitedAt: new Date(2026, 11, 4, 14).toISOString(),
      latestRun: {
        runId: RunId.make("result-run"),
        status: "completed",
        requestedAt: yesterday,
        startedAt: yesterday,
        completedAt: yesterday,
        assistantMessageId: null,
      },
    });
    const makeRow = (
      entry: ReturnType<typeof makeThreadShellFixture>,
    ): ThreadListV2ThreadListItem => {
      const base = thread(entry.id, "a") as ThreadListV2ThreadListItem;
      return { ...base, item: { ...base.item, thread: entry } };
    };
    const needsInput = makeRow(
      makeThreadShellFixture({ id: ThreadId.make("question"), hasPendingUserInput: true }),
    );
    const working = makeRow(
      makeThreadShellFixture({ id: ThreadId.make("working"), remoteWorking: true }),
    );
    const idle = thread("idle", "b", today);
    const keys = (resultRow: ThreadListV2ThreadListItem, collapsed?: ReadonlySet<string>) =>
      chronologicalDrawerItems([idle, working, resultRow, needsInput], now, true, collapsed).map(
        (row) => row.key,
      );
    expect(keys(makeRow(result))).toEqual([
      "drawer-section:priority",
      "drawer-chrono:question",
      "drawer-chrono:result",
      "drawer-chrono:working",
      "drawer-date:today",
      "drawer-chrono:idle",
    ]);
    const read = makeRow({ ...result, lastVisitedAt: today });
    expect(keys(read)).toEqual([
      "drawer-section:priority",
      "drawer-chrono:question",
      "drawer-chrono:working",
      "drawer-date:today",
      "drawer-chrono:idle",
      "drawer-date:yesterday",
      "drawer-chrono:result",
    ]);
    expect(keys(read, new Set(["drawer-section:priority", "drawer-date:yesterday"]))).toEqual([
      "drawer-section:priority",
      "drawer-date:today",
      "drawer-chrono:idle",
      "drawer-date:yesterday",
    ]);
  });

  it("buckets dates relative to the start of today", () => {
    const now = new Date(2026, 11, 5, 9);
    const at = (days: number) => new Date(2026, 11, 5 - days, 12).getTime();
    expect(drawerDateBucket(at(0), now)).toEqual({ kind: "today" });
    expect(drawerDateBucket(at(1), now)).toEqual({ kind: "yesterday" });
    expect(drawerDateBucket(at(5), now)).toEqual({ kind: "week" });
    expect(drawerDateBucket(at(20), now)).toEqual({ kind: "month" });
    expect(drawerDateBucket(new Date(2026, 8, 3).getTime(), now)).toEqual({
      kind: "calendar",
      year: 2026,
      month: 8,
    });
  });

  it("lists chats newest first under date headings, with drafts leading", () => {
    const now = new Date("2026-12-05T18:00:00.000Z");
    const rows = chronologicalDrawerItems(
      [
        thread("old", "a", "2026-12-01T12:00:00.000Z"),
        pending("draft", "a"),
        thread("new", "b", "2026-12-05T17:00:00.000Z"),
      ],
      now,
    );
    expect(rows.map((row) => row.key)).toEqual([
      "drawer-chrono:draft",
      "drawer-date:today",
      "drawer-chrono:new",
      "drawer-date:week",
      "drawer-chrono:old",
    ]);
  });

  it("keeps pinned chats in a Pinned section above Priority and dates until unpinned", () => {
    const now = new Date("2026-12-05T18:00:00.000Z");
    const pinnedChat = thread("pinned", "a", "2026-12-05T17:30:00.000Z", true);
    const items = [thread("new", "b", "2026-12-05T17:00:00.000Z"), pinnedChat];
    for (const prioritize of [false, true]) {
      expect(chronologicalDrawerItems(items, now, prioritize).map((row) => row.key)).toEqual([
        "drawer-section:pinned",
        "drawer-chrono:pinned",
        "drawer-date:today",
        "drawer-chrono:new",
      ]);
    }
    expect(
      chronologicalDrawerItems(items, now, false, new Set(["drawer-section:pinned"])).map(
        (row) => row.key,
      ),
    ).toEqual(["drawer-section:pinned", "drawer-date:today", "drawer-chrono:new"]);
    const unpinned = {
      ...pinnedChat,
      item: { ...(pinnedChat as ThreadListV2ThreadListItem).item, pinned: false },
    };
    expect(chronologicalDrawerItems([items[0]!, unpinned], now).map((row) => row.key)).toEqual([
      "drawer-date:today",
      "drawer-chrono:pinned",
      "drawer-chrono:new",
    ]);
  });

  it("handles DST spring-forward and fall-back boundaries using local calendar dates", () => {
    const previousTz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      // Spring-forward: 2026-03-08 is a 23-hour day in America/New_York.
      const afterSpringForward = new Date(2026, 2, 9, 9, 0);
      expect(drawerDateBucket(new Date(2026, 2, 7, 23, 30).getTime(), afterSpringForward)).toEqual({
        kind: "week",
      });
      expect(drawerDateBucket(new Date(2026, 2, 8, 0, 30).getTime(), afterSpringForward)).toEqual({
        kind: "yesterday",
      });

      // Fall-back: 2026-11-01 is a 25-hour day in America/New_York.
      const afterFallBack = new Date(2026, 10, 2, 9, 0);
      expect(drawerDateBucket(new Date(2026, 10, 1, 0, 30).getTime(), afterFallBack)).toEqual({
        kind: "yesterday",
      });
      expect(drawerDateBucket(new Date(2026, 9, 31, 23, 30).getTime(), afterFallBack)).toEqual({
        kind: "week",
      });
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it("falls back to createdAt and buckets missing or invalid timestamps safely as older", () => {
    const now = new Date(2026, 11, 5, 18, 0);
    expect(drawerDateBucket(Number.NEGATIVE_INFINITY, now)).toEqual({ kind: "older" });
    expect(drawerDateBucket(Number.NaN, now)).toEqual({ kind: "older" });
    expect(drawerDateBucket(1e16, now)).toEqual({ kind: "older" });

    const createdOnly = {
      type: "v2-thread",
      key: "created-only",
      item: {
        thread: {
          environmentId,
          projectId: ProjectId.make("a"),
          updatedAt: "",
          createdAt: new Date(2026, 11, 5, 10, 0).toISOString(),
        },
      },
    } as ThreadListV2ListItem;
    const undated = {
      type: "v2-thread",
      key: "undated",
      item: {
        thread: {
          environmentId,
          projectId: ProjectId.make("a"),
          updatedAt: "not-a-date",
          createdAt: "also-invalid",
        },
      },
    } as ThreadListV2ListItem;

    const rows = chronologicalDrawerItems([undated, createdOnly], now);
    expect(rows.map((row) => row.key)).toEqual([
      "drawer-date:today",
      "drawer-chrono:created-only",
      "drawer-date:older",
      "drawer-chrono:undated",
    ]);
  });
});

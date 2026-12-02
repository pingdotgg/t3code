import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  arrangeInColumns,
  layoutProjectPicker,
  PROJECT_PICKER_RECENT_WINDOW_MS,
  projectPickerListColumns,
  rankProjectsForPicker,
  summarizeProjectPickerActivity,
  type ProjectPickerActivity,
} from "./projectPicker.logic";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const environmentId = EnvironmentId.make("environment-local");

function project(name: string, options: { pinned?: boolean; members?: string[] } = {}) {
  return {
    projectKey: `key-${name}`,
    displayName: name,
    pinned: options.pinned ?? false,
    memberProjectRefs: (options.members ?? [name]).map((id) => ({
      environmentId,
      projectId: ProjectId.make(id),
    })),
  };
}

let threadCount = 0;
function thread(
  projectId: string,
  ageMs: number,
  options: { archived?: boolean; parent?: string; working?: boolean } = {},
) {
  threadCount += 1;
  const at = new Date(NOW - ageMs).toISOString();
  const id = ThreadId.make(`thread-${threadCount}`);
  return {
    id,
    environmentId,
    projectId,
    archivedAt: options.archived ? at : null,
    createdAt: at,
    updatedAt: at,
    latestUserAuthoredMessageAt: at,
    working: options.working ?? false,
    lineage: {
      rootThreadId: options.parent ? ThreadId.make(options.parent) : id,
      parentThreadId: options.parent ? ThreadId.make(options.parent) : null,
      relationshipToParent: options.parent ? ("subagent" as const) : null,
    },
  };
}

function summarize(
  projects: ReturnType<typeof project>[],
  threads: ReturnType<typeof thread>[],
): ReadonlyMap<string, ProjectPickerActivity> {
  return summarizeProjectPickerActivity({
    projects,
    threads,
    delegatedUnderParent: new Set(),
    isWorking: (candidate) => candidate.working,
    nowMs: NOW,
  });
}

const names = (projects: ReadonlyArray<{ displayName: string }>) =>
  projects.map((entry) => entry.displayName);

describe("summarizeProjectPickerActivity", () => {
  it("counts chats inside the window, the newest chat and working chats", () => {
    const web = project("web", { members: ["web-local", "web-remote"] });
    const activity = summarize(
      [web],
      [
        thread("web-local", 2 * 60 * 1000, { working: true }),
        thread("web-remote", 3 * DAY),
        thread("web-local", PROJECT_PICKER_RECENT_WINDOW_MS + DAY),
      ],
    );
    expect(activity.get(web.projectKey)).toEqual({
      recentChats: 2,
      lastChatAt: NOW - 2 * 60 * 1000,
      workingChats: 1,
    });
  });

  it("leaves out archived chats and subagent threads", () => {
    const web = project("web");
    const activity = summarize(
      [web],
      [
        thread("web", DAY),
        thread("web", DAY, { archived: true }),
        thread("web", DAY, { parent: "thread-1" }),
      ],
    );
    expect(activity.get(web.projectKey)?.recentChats).toBe(1);
  });

  it("ignores chats in projects it was not given", () => {
    expect(summarize([project("web")], [thread("elsewhere", DAY)]).size).toBe(0);
  });
});

describe("rankProjectsForPicker", () => {
  it("puts pinned projects first in their given order, then the most recent chats", () => {
    const busy = project("busy");
    const quiet = project("quiet");
    const pinnedQuiet = project("pinned-quiet", { pinned: true });
    const pinnedIdle = project("pinned-idle", { pinned: true });
    const activity = summarize(
      [busy, quiet, pinnedQuiet, pinnedIdle],
      [thread("busy", DAY), thread("busy", 2 * DAY), thread("quiet", DAY)],
    );
    expect(names(rankProjectsForPicker([quiet, pinnedIdle, busy, pinnedQuiet], activity))).toEqual([
      "pinned-idle",
      "pinned-quiet",
      "busy",
      "quiet",
    ]);
  });

  it("breaks a tie in recent chats by the newest chat, then by name", () => {
    const older = project("older");
    const newer = project("newer");
    const beta = project("Beta");
    const alpha = project("alpha");
    const activity = summarize(
      [older, newer, beta, alpha],
      [thread("older", 3 * DAY), thread("newer", DAY)],
    );
    expect(names(rankProjectsForPicker([older, beta, alpha, newer], activity))).toEqual([
      "newer",
      "older",
      "alpha",
      "Beta",
    ]);
  });

  it("orders by name when the chat count and the newest chat are both tied", () => {
    const zed = project("zed");
    const amber = project("amber");
    const activity = summarize([zed, amber], [thread("zed", DAY), thread("amber", DAY)]);
    expect(names(rankProjectsForPicker([zed, amber], activity))).toEqual(["amber", "zed"]);
  });

  it("keeps pinned projects in their given order, whatever their activity", () => {
    const idle = project("idle", { pinned: true });
    const busy = project("busy", { pinned: true });
    const activity = summarize([idle, busy], [thread("busy", DAY), thread("busy", 2 * DAY)]);
    expect(names(rankProjectsForPicker([idle, busy], activity))).toEqual(["idle", "busy"]);
  });

  it("puts projects with no chats at all last, A to Z", () => {
    const stale = project("stale");
    const empty = project("empty");
    const blank = project("blank");
    const activity = summarize([stale, empty, blank], [thread("stale", 300 * DAY)]);
    expect(names(rankProjectsForPicker([empty, blank, stale], activity))).toEqual([
      "stale",
      "blank",
      "empty",
    ]);
  });

  it("ranks a project with no recent chats by its newest chat", () => {
    const stale = project("stale");
    const ancient = project("ancient");
    const activity = summarize(
      [stale, ancient],
      [thread("stale", 20 * DAY), thread("ancient", 200 * DAY)],
    );
    expect(names(rankProjectsForPicker([ancient, stale], activity))).toEqual(["stale", "ancient"]);
  });

  it("does not let one stray chat beat a project used every day", () => {
    const daily = project("daily");
    const stray = project("stray");
    const activity = summarize(
      [daily, stray],
      [thread("daily", 2 * DAY), thread("daily", 3 * DAY), thread("stray", 60 * 1000)],
    );
    expect(names(rankProjectsForPicker([stray, daily], activity))).toEqual(["daily", "stray"]);
  });
});

describe("layoutProjectPicker", () => {
  const matches = (entry: { displayName: string }, query: string) =>
    entry.displayName.toLowerCase().includes(query.toLowerCase());

  it("fills the tiles in rank order and lists the rest A to Z", () => {
    const ranked = ["zeta", "Mid", "alpha", "beta", "delta"].map((name) => project(name));
    const layout = layoutProjectPicker({ ranked, query: "", matches, tileCount: 2 });
    expect(names(layout.tiles)).toEqual(["zeta", "Mid"]);
    expect(names(layout.list)).toEqual(["alpha", "beta", "delta"]);
  });

  it("sends pinned projects past the tile count to the list, ahead of no unpinned tile", () => {
    const ranked = rankProjectsForPicker(
      [
        project("busy"),
        project("pin-a", { pinned: true }),
        project("pin-b", { pinned: true }),
        project("pin-c", { pinned: true }),
      ],
      summarize([project("busy")], [thread("busy", DAY)]),
    );
    const layout = layoutProjectPicker({ ranked, query: "", matches, tileCount: 2 });
    expect(names(layout.tiles)).toEqual(["pin-a", "pin-b"]);
    expect(names(layout.list)).toEqual(["busy", "pin-c"]);
  });

  it("gives the tiles to names that start with the query", () => {
    const ranked = ["my-t3-fork", "infra", "t3code", "t3-ops"].map((name) => project(name));
    const layout = layoutProjectPicker({ ranked, query: " t3 ", matches, tileCount: 2 });
    expect(names(layout.tiles)).toEqual(["t3code", "t3-ops"]);
    expect(names(layout.list)).toEqual(["my-t3-fork"]);
  });
});

describe("projectPickerListColumns", () => {
  it("uses four columns on the full layout and adds a fourth to a crowded compact one", () => {
    expect(projectPickerListColumns("full", 3)).toBe(4);
    expect(projectPickerListColumns("compact", 21)).toBe(3);
    expect(projectPickerListColumns("compact", 22)).toBe(4);
  });
});

describe("arrangeInColumns", () => {
  it("reads down each column and returns rows across them", () => {
    expect(arrangeInColumns(["a", "b", "c", "d", "e", "f", "g"], 3)).toEqual([
      ["a", "d", "g"],
      ["b", "e"],
      ["c", "f"],
    ]);
    expect(arrangeInColumns([], 4)).toEqual([]);
  });
});

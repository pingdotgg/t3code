import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { HomeProjectScope } from "../home/homeThreadList";
import type { ThreadListV2ListItem } from "./threadListV2";
import {
  drawerListOptions,
  drawerProjectItems,
  showDrawerProjectGroups,
} from "./drawer-project-items";

const environmentId = EnvironmentId.make("env");
const project = (key: string, refs: string[]): HomeProjectScope =>
  ({
    key,
    title: key,
    projectRefs: refs.map((ref) => ({ environmentId, projectId: ProjectId.make(ref) })),
  }) as unknown as HomeProjectScope;
const thread = (key: string, projectId: string): ThreadListV2ListItem =>
  ({
    type: "v2-thread",
    key,
    item: { thread: { environmentId, projectId: ProjectId.make(projectId) } },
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
    expect(rows.map((row) => row.type)).toEqual(["drawer-projects-label", "drawer-project"]);
    expect(rows[1]).toMatchObject({ title: "project", expanded: false, count: 1 });
  });

  it("expands matching chats and drafts as stable list rows for grouped project roots", () => {
    const rows = drawerProjectItems(
      [project("group", ["a", "b"]), project("other", ["c"])],
      [thread("chat-a", "a"), pending("draft-b", "b"), thread("chat-c", "c")],
      new Set(["group"]),
    );
    expect(rows.map((row) => row.type)).toEqual([
      "drawer-projects-label",
      "drawer-project",
      "drawer-project-thread",
      "drawer-project-thread",
      "drawer-project",
    ]);
    expect(rows[2]).toMatchObject({
      key: "drawer-project-thread:group:chat-a",
      item: { key: "chat-a" },
    });
    expect(rows[3]).toMatchObject({
      key: "drawer-project-thread:group:draft-b",
      item: { key: "draft-b" },
    });
    expect(rows[4]).toMatchObject({ title: "other", expanded: false, count: 1 });
  });

  it("does not create project sections when no projects are present", () => {
    expect(drawerProjectItems([], [thread("chat", "a")], new Set())).toEqual([]);
  });
});

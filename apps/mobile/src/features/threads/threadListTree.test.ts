import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentConnectionSummary } from "@t3tools/client-runtime/state/presentation";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import type { HomeProjectScope } from "../home/homeThreadList";
import { buildThreadListTreeItems, threadListTreeItemsAreEqual } from "./threadListTree";
import type { ThreadListV2ListItem, ThreadListV2ThreadListItem } from "./threadListV2";

const DESK = EnvironmentId.make("desk");
const STUDIO = EnvironmentId.make("studio");

function environment(environmentId: EnvironmentId, label: string): EnvironmentConnectionSummary {
  return {
    environmentId,
    environmentLabel: label,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled: true,
    connectionState: "connected",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

function project(environmentId: EnvironmentId, id: string): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/workspaces/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

function scope(key: string, projects: EnvironmentProject[]): HomeProjectScope {
  return {
    key,
    title: key,
    representative: projects[0]!,
    projects,
    projectRefs: projects.map((member) => ({
      environmentId: member.environmentId,
      projectId: member.id,
    })),
    pinned: false,
    archived: false,
  };
}

function row(
  environmentId: EnvironmentId,
  id: string,
  projectId: string,
  options: { readonly pinned?: boolean; readonly variant?: "card" | "slim" } = {},
): ThreadListV2ThreadListItem {
  const thread = makeThreadShellFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
  });
  return {
    type: "v2-thread",
    key: `v2-thread:${environmentId}:${id}`,
    item: {
      thread,
      variant: options.variant ?? "card",
      snoozed: false,
      pinned: options.pinned ?? false,
      wokeAt: null,
      isLast: false,
    },
    snoozeWakeLabelText: undefined,
    timeLabel: "1m",
    showTrailingDivider: true,
    hasQueuedMessages: false,
    reorderSupported: false,
    canMoveUp: false,
    canMoveDown: false,
  };
}

const SETTLED_SHELF: ThreadListV2ListItem = {
  type: "v2-settled-shelf",
  key: "v2-settled-shelf",
  count: 1,
  expanded: true,
  disabled: false,
};

const app = scope("app", [project(DESK, "app-desk"), project(STUDIO, "app-studio")]);
const docs = scope("docs", [project(DESK, "docs")]);

function build(
  items: ThreadListV2ListItem[],
  options: {
    readonly environments?: EnvironmentConnectionSummary[];
    readonly collapsedKeys?: string[];
    readonly selectedThreadKey?: string;
    readonly keepEmptyEnvironments?: boolean;
  } = {},
) {
  return buildThreadListTreeItems({
    items,
    environments: options.environments ?? [
      environment(STUDIO, "Studio"),
      environment(DESK, "Desk"),
    ],
    machineByEnvironmentId: new Map([[DESK, "laptop"]]),
    scopes: [app, docs],
    collapsedKeys: new Set(options.collapsedKeys),
    selectedThreadKey: options.selectedThreadKey ?? null,
    keepEmptyEnvironments: options.keepEmptyEnvironments ?? true,
  });
}

const keys = (items: ReturnType<typeof build>) => items.map((item) => item.key);

describe("buildThreadListTreeItems", () => {
  const pinned = row(DESK, "pinned", "docs", { pinned: true });
  const studioApp = row(STUDIO, "studio-app", "app-studio");
  const deskDocs = row(DESK, "desk-docs", "docs");
  const deskApp = row(DESK, "desk-app", "app-desk");
  const settled = row(DESK, "settled", "docs", { variant: "slim" });
  const list = [pinned, studioApp, deskDocs, deskApp, SETTLED_SHELF, settled];

  it("folders active rows under each environment and keeps pinned rows and shelves in place", () => {
    const items = build(list);
    expect(keys(items)).toEqual([
      pinned.key,
      "v2-tree-environment:desk",
      "v2-tree-folder:desk|app",
      deskApp.key,
      "v2-tree-folder:desk|docs",
      deskDocs.key,
      "v2-tree-environment:studio",
      "v2-tree-folder:studio|app",
      studioApp.key,
      "v2-settled-shelf",
      settled.key,
    ]);
    expect(items[1]).toMatchObject({ label: "Desk", machine: "laptop", count: 2, expanded: true });
    expect(items[7]).toMatchObject({ project: { id: "app-studio" }, count: 1 });
    expect(items[3]).toMatchObject({ underEnvironment: true, showTrailingDivider: false });
    expect(items[0]).toMatchObject({ showTrailingDivider: false });
    expect(items[10]).not.toHaveProperty("underEnvironment");
  });

  it("keeps only the open thread in a closed folder", () => {
    const deskDocsTwo = row(DESK, "desk-docs-2", "docs");
    const items = build([deskDocs, deskDocsTwo], {
      collapsedKeys: ["folder:desk|docs"],
      selectedThreadKey: `${DESK}:desk-docs-2`,
    });
    expect(keys(items)).toEqual([
      "v2-tree-environment:desk",
      "v2-tree-folder:desk|docs",
      deskDocsTwo.key,
      "v2-tree-environment:studio",
    ]);
    expect(items[1]).toMatchObject({ expanded: false, count: 2, toggleKey: "folder:desk|docs" });
  });

  it("keeps only the folder holding the open thread under a closed environment", () => {
    const items = build(list, {
      collapsedKeys: ["environment:desk"],
      selectedThreadKey: `${DESK}:desk-docs`,
    });
    expect(keys(items).slice(1, 4)).toEqual([
      "v2-tree-environment:desk",
      "v2-tree-folder:desk|docs",
      deskDocs.key,
    ]);
    expect(items[1]).toMatchObject({ expanded: false, count: 2 });
    expect(items[2]).toMatchObject({ expanded: false, toggleKey: "environment:desk" });
  });

  it("lists flat folders without environment headers when one environment is listed", () => {
    const items = build(list, { environments: [environment(DESK, "Desk")] });
    expect(keys(items).slice(0, 6)).toEqual([
      pinned.key,
      "v2-tree-folder:app",
      studioApp.key,
      deskApp.key,
      "v2-tree-folder:docs",
      deskDocs.key,
    ]);
    expect(items[1]).toMatchObject({ toggleKey: "folder:app", project: { id: "app-desk" } });
    expect(items[2]).not.toHaveProperty("underEnvironment");
  });

  it("drops environments without threads only when asked", () => {
    expect(keys(build([deskDocs]))).toContain("v2-tree-environment:studio");
    expect(keys(build([deskDocs], { keepEmptyEnvironments: false }))).toEqual([
      "v2-tree-folder:docs",
      deskDocs.key,
    ]);
  });
});

describe("threadListTreeItemsAreEqual", () => {
  it("re-renders a row that moves into or out of a folder", () => {
    const flat = row(DESK, "a", "docs");
    const [header, folder, entry] = build([flat]);
    expect(threadListTreeItemsAreEqual(folder!, { ...folder! })).toBe(true);
    expect(threadListTreeItemsAreEqual(entry!, { ...entry! })).toBe(true);
    expect(threadListTreeItemsAreEqual(header!, folder!)).toBe(false);
    expect(threadListTreeItemsAreEqual({ ...flat, showTrailingDivider: false }, entry!)).toBe(
      false,
    );
    expect(threadListTreeItemsAreEqual(SETTLED_SHELF, { ...SETTLED_SHELF })).toBe(true);
  });
});

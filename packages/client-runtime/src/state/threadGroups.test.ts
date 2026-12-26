import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
import { DEFAULT_SIDEBAR_ROW_LAYOUT, resolveSidebarRowLines } from "../threadRowLayout.ts";
import {
  createThreadGroupDestinationsCache,
  threadGroupDestinations,
  threadGroupRowLayout,
  threadGroupRows,
} from "./threadGroups.ts";

describe("threadGroupDestinations", () => {
  it("offers a new thread only where one can start, and names machines when they differ", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const offline = EnvironmentId.make("offline");
    const web = ProjectId.make("web");
    const destinations = (members: ReadonlyArray<readonly [EnvironmentId, string]>) =>
      threadGroupDestinations({
        members: members.map(([environmentId, projectId]) => ({
          environmentId,
          projectId: ProjectId.make(projectId),
        })),
        // The offline machine and the archived project take no new thread.
        projectLabel: ({ environmentId, projectId }) =>
          environmentId === offline || projectId === "archived" ? null : `Project ${projectId}`,
        environmentLabel: (environmentId) => `Machine ${environmentId}`,
      });

    // One place to start: the menu item opens its draft with no submenu.
    expect(
      destinations([
        [local, "web"],
        [local, "web"],
        [offline, "web"],
        [local, "archived"],
      ]),
    ).toEqual([
      {
        projectRef: { environmentId: local, projectId: web },
        projectLabel: "Project web",
        environmentLabel: null,
      },
    ]);
    expect(
      destinations([
        [local, "web"],
        [remote, "web"],
      ]).map((destination) => `${destination.projectLabel} on ${destination.environmentLabel}`),
    ).toEqual(["Project web on Machine local", "Project web on Machine remote"]);
  });

  it("keeps a group's destinations while they stay the same", () => {
    const local = EnvironmentId.make("local");
    const member = (groupId: string, projectId: string, archivedAt: string | null = null) => ({
      group: { id: groupId, name: groupId },
      archivedAt,
      environmentId: local,
      projectId: ProjectId.make(projectId),
    });
    const read = createThreadGroupDestinationsCache();
    const options = {
      projectLabel: ({ projectId }: { projectId: string }) => `Project ${projectId}`,
      environmentLabel: () => null,
    };
    const first = read({ ...options, threads: [member("A", "web"), member("B", "api")] });
    // A new member in an existing project, and a change to another group, keep A's array.
    const second = read({
      ...options,
      threads: [member("A", "web"), member("A", "web"), member("B", "docs")],
    });
    expect(second("A")).toBe(first("A"));
    expect(second("B").map((destination) => destination.projectLabel)).toEqual(["Project docs"]);
    // Archived members offer no destination.
    expect(read({ ...options, threads: [member("A", "web", "2026-01-01")] })("A")).toEqual([]);
  });
});

describe("threadGroupRowLayout", () => {
  // regression: #65764 a removed provider instance left an empty line under a grouped title
  it("folds the line under the title when only a missing provider icon would fill it", () => {
    const linked = previewThreads({
      environmentId: EnvironmentId.make("local"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: Date.parse("2026-01-01T00:00:00.000Z"),
      random: null,
    }).find(({ thread }) => thread.pullRequests.length > 0)!.thread;
    const group = { id: "group", name: "Group" };
    const thread = { ...linked, group };
    const sibling = {
      ...linked,
      group,
      pullRequests: [],
      modelSelection: { ...linked.modelSelection, instanceId: ProviderInstanceId.make("other") },
    };
    const { differences } = threadGroupRows([thread, sibling], new Map()).get(thread)!;
    const bottomLine = (drawn: ReadonlyArray<string>) => {
      const layout = threadGroupRowLayout(
        differences,
        DEFAULT_SIDEBAR_ROW_LAYOUT,
        drawn.includes("agents"),
      );
      return resolveSidebarRowLines({
        lines: layout,
        titleLine: "top",
        keepLines: layout.keepLines,
        hasContent: (token) => drawn.includes(token.id),
      }).bottom;
    };

    expect(bottomLine(["title", "pullRequest", "agents"])).not.toBeNull();
    expect(bottomLine(["title", "pullRequest", "subagents"])).not.toBeNull();
    expect(bottomLine(["title", "pullRequest"])).toBeNull();
  });
});

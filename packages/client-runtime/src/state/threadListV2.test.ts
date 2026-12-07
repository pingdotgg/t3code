import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });

  it("keeps a working thread in created_at order inside project folders when threadSortOrder is created_at", () => {
    const projectRef = {
      environmentId: active!.environmentId,
      projectId: active!.projectId,
    };
    const olderWorking = {
      ...working!,
      projectId: projectRef.projectId,
      createdAt: "2026-06-01T10:00:00.000Z",
      updatedAt: "2026-06-01T12:00:00.000Z",
      latestUserMessageAt: "2026-06-01T12:00:00.000Z",
      latestUserAuthoredMessageAt: "2026-06-01T12:00:00.000Z",
    };
    const newerIdle = {
      ...active!,
      projectId: projectRef.projectId,
      createdAt: "2026-06-01T11:00:00.000Z",
      updatedAt: "2026-06-01T11:00:00.000Z",
      latestUserMessageAt: "2026-06-01T11:00:00.000Z",
      latestUserAuthoredMessageAt: "2026-06-01T11:00:00.000Z",
    };
    const projectFolders = {
      groups: [{ key: "project-1", memberProjectRefs: [projectRef] }],
      collapsedKeys: new Set<string>(),
      showAllKeys: new Set<string>(),
    };

    const createdOrder = buildThreadListV2Items({
      threads: [olderWorking, newerIdle],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      projectFolders,
      threadSortOrder: "created_at",
    });
    expect(createdOrder.items.map((item) => item.thread.id)).toEqual([
      newerIdle.id,
      olderWorking.id,
    ]);

    const updatedOrder = buildThreadListV2Items({
      threads: [olderWorking, newerIdle],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      projectFolders,
      threadSortOrder: "updated_at",
    });
    expect(updatedOrder.items.map((item) => item.thread.id)).toEqual([
      olderWorking.id,
      newerIdle.id,
    ]);
  });
});

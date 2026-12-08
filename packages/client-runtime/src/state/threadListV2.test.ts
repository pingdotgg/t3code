import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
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

  // regression: #51232 project folders listed a group's active threads with no group heading
  it("heads a group in each project folder that lists its active threads", () => {
    const group = { id: "feature-x", name: "Feature X" };
    const [web, api] = [ProjectId.make("web"), ProjectId.make("api")];
    const thread = (id: string, projectId: ProjectId, settled = false) => ({
      ...active!,
      id: ThreadId.make(id),
      projectId,
      group,
      ...(settled ? { settledOverride: "settled" as const } : {}),
    });
    const layout = buildThreadListV2Items({
      threads: [thread("a", web), thread("b", web), thread("c", api), thread("d", web, true)],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      projectFolders: {
        groups: [web, api].map((projectId) => ({
          key: projectId,
          memberProjectRefs: [{ environmentId: active!.environmentId, projectId }],
        })),
        collapsedKeys: new Set(),
        showAllKeys: new Set(),
      },
    });

    expect(
      layout.items.map((item) => [item.thread.id, item.variant, item.outline?.heading ?? null]),
    ).toEqual([
      ["a", "folder", "Feature X  ·  2"],
      ["b", "folder", null],
      ["c", "folder", "Feature X  ·  1"],
      ["d", "slim", "Feature X  ·  1"],
    ]);
  });
});

import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  selectNextAttentionThread,
} from "./threadList.ts";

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
});

describe("selectNextAttentionThread", () => {
  it("walks pinned then active threads, wraps around, and skips settled, snoozed, archived and current", () => {
    const pinnedThread = { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" };
    const activeThread = { ...active! };
    const snoozedThread = {
      ...working!,
      snoozedAt: "2026-06-01T00:00:00.000Z",
      snoozedUntil: "2026-06-03T00:00:00.000Z",
    };
    const settledThread = { ...settledOpen!, settledOverride: "settled" as const };
    const archivedThread = { ...settledOther!, archivedAt: "2026-06-01T00:00:00.000Z" };
    const threads = [archivedThread, settledThread, snoozedThread, activeThread, pinnedThread];

    const fromPinned = selectNextAttentionThread({
      threads,
      now: NOW,
      current: { environmentId: pinnedThread.environmentId, threadId: pinnedThread.id },
    });
    expect(fromPinned?.id).toBe(activeThread.id);

    const wrapped = selectNextAttentionThread({
      threads,
      now: NOW,
      current: { environmentId: activeThread.environmentId, threadId: activeThread.id },
    });
    expect(wrapped?.id).toBe(pinnedThread.id);

    const fromSettled = selectNextAttentionThread({
      threads,
      now: NOW,
      current: { environmentId: settledThread.environmentId, threadId: settledThread.id },
    });
    expect(fromSettled?.id).toBe(pinnedThread.id);

    const alone = selectNextAttentionThread({
      threads: [activeThread, snoozedThread, settledThread, archivedThread],
      now: NOW,
      current: { environmentId: activeThread.environmentId, threadId: activeThread.id },
    });
    expect(alone).toBeNull();
  });
});

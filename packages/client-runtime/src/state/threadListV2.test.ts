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
const [pinned, active, working, settledOpen, settledOther, waiting, failed, idle] = previewThreads({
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
  it("walks pinned then newest active threads, wraps around, and skips current, settled, snoozed, archived and working", () => {
    const pinnedThread = { ...idle!, pinnedAt: "2026-06-01T00:00:00.000Z" };
    const pinnedWorkingThread = { ...waiting!, pinnedAt: "2026-06-01T00:00:00.000Z" };
    const newerActiveThread = {
      ...active!,
      createdAt: "2026-05-01T00:00:00.000Z",
      latestRun: {
        ...active!.latestRun!,
        completedAt: "2026-06-01T23:55:00.000Z",
      },
    };
    const olderActiveThread = { ...working! };
    const workingThread = { ...pinned! };
    const snoozedThread = {
      ...failed!,
      snoozedAt: "2026-06-01T23:59:00.000Z",
      snoozedUntil: "2026-06-03T00:00:00.000Z",
    };
    const settledThread = { ...settledOpen!, settledOverride: "settled" as const };
    const archivedThread = { ...settledOther!, archivedAt: "2026-06-01T00:00:00.000Z" };
    const threads = [
      archivedThread,
      settledThread,
      snoozedThread,
      workingThread,
      olderActiveThread,
      newerActiveThread,
      pinnedWorkingThread,
      pinnedThread,
    ];

    const fromPinned = selectNextAttentionThread({
      threads,
      now: NOW,
      current: { environmentId: pinnedThread.environmentId, threadId: pinnedThread.id },
    });
    expect(fromPinned?.id).toBe(newerActiveThread.id);

    const fromNewerActive = selectNextAttentionThread({
      threads,
      now: NOW,
      current: { environmentId: newerActiveThread.environmentId, threadId: newerActiveThread.id },
    });
    expect(fromNewerActive?.id).toBe(olderActiveThread.id);

    const wrapped = selectNextAttentionThread({
      threads,
      now: NOW,
      current: { environmentId: olderActiveThread.environmentId, threadId: olderActiveThread.id },
    });
    expect(wrapped?.id).toBe(pinnedThread.id);

    const fromSettled = selectNextAttentionThread({
      threads,
      now: NOW,
      current: { environmentId: settledThread.environmentId, threadId: settledThread.id },
    });
    expect(fromSettled?.id).toBe(pinnedThread.id);

    const fromWorking = selectNextAttentionThread({
      threads,
      now: NOW,
      current: { environmentId: workingThread.environmentId, threadId: workingThread.id },
    });
    expect(fromWorking?.id).toBe(pinnedThread.id);

    const alone = selectNextAttentionThread({
      threads: [
        newerActiveThread,
        workingThread,
        pinnedWorkingThread,
        snoozedThread,
        settledThread,
        archivedThread,
      ],
      now: NOW,
      current: { environmentId: newerActiveThread.environmentId, threadId: newerActiveThread.id },
    });
    expect(alone).toBeNull();
  });
});

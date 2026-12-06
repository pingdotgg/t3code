import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  threadListV2ListItemsAreEqual,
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
    expect(
      rows.map((row) => (row.type === "v2-thread" ? row.showPinnedSectionDivider : null)),
    ).toEqual([true, false, null, false, null, false]);
  });

  it("omits showPinnedSectionDivider for pinned-only lists and during search, and tracks it in equality", () => {
    const pinnedFirst = {
      ...pinned!,
      title: "Needle pinned first",
      pinnedAt: "2026-06-01T10:00:00.000Z",
      pinOrderKey: "a",
    };
    const pinnedSecond = {
      ...working!,
      title: "Needle pinned second",
      pinnedAt: "2026-06-01T09:00:00.000Z",
      pinOrderKey: "b",
    };
    const activeMatch = {
      ...active!,
      title: "Needle active match",
    };
    const settledOnly = {
      ...settledOther!,
      settledOverride: "settled" as const,
    };

    const pinnedOnlyLayout = buildThreadListV2Items({
      threads: [pinnedFirst, pinnedSecond, settledOnly],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    const pinnedOnlyRows = buildThreadListV2ListItems({
      ...pinnedOnlyLayout,
      pendingTasks: [],
    });
    expect(
      pinnedOnlyRows.map((row) => (row.type === "v2-thread" ? row.showPinnedSectionDivider : null)),
    ).toEqual([false, false, null, false]);

    const searchLayout = buildThreadListV2Items({
      threads: [pinnedFirst, activeMatch],
      environmentId: null,
      searchQuery: "Needle",
      now: NOW,
    });
    expect(searchLayout.searching).toBe(true);
    const searchRows = buildThreadListV2ListItems({
      ...searchLayout,
      pendingTasks: [],
    });
    expect(
      searchRows.map((row) => (row.type === "v2-thread" ? row.showPinnedSectionDivider : null)),
    ).toEqual([false, false]);

    const normalLayout = buildThreadListV2Items({
      threads: [pinnedFirst, activeMatch],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    const normalRows = buildThreadListV2ListItems({
      ...normalLayout,
      pendingTasks: [],
    });
    const dividerRow = normalRows[0]!;
    expect(dividerRow.type).toBe("v2-thread");
    if (dividerRow.type === "v2-thread") {
      expect(dividerRow.showPinnedSectionDivider).toBe(true);
      expect(threadListV2ListItemsAreEqual(dividerRow, { ...dividerRow })).toBe(true);
      expect(
        threadListV2ListItemsAreEqual(dividerRow, {
          ...dividerRow,
          showPinnedSectionDivider: false,
        }),
      ).toBe(false);
    }
  });
});

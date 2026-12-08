import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  threadGroupListItemsAreEqual,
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

  it("gives a group its own row in each shelf and hides only its members when collapsed", () => {
    const group = { id: "layout", name: "Sidebar improvements" };
    const layout = buildThreadListV2Items({
      threads: [
        { ...active!, group, hasPendingApprovals: true },
        { ...working!, group },
        pinned!,
        { ...settledOpen!, group, settledOverride: "settled" },
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    const input = { ...layout, pendingTasks: [] };
    const loading = buildThreadListV2ListItems({ ...input, shelfPreferencesLoading: true });
    const expanded = buildThreadListV2ListItems(input);
    const collapsed = buildThreadListV2ListItems({
      ...input,
      collapsedGroupIds: new Set([group.id]),
    });
    const headings = (rows: typeof expanded) =>
      rows.filter((row) => row.type === "v2-thread-group");
    expect(headings(loading)).toMatchObject([{ disabled: true }, { disabled: true }]);
    expect(threadGroupListItemsAreEqual(headings(loading)[0]!, headings(expanded)[0]!)).toBe(false);
    expect(headings(expanded)).toMatchObject([
      { name: group.name, count: 2, collapsed: false },
      { name: group.name, count: 1, collapsed: false },
    ]);
    expect(expanded.filter((row) => row.type === "v2-thread")).toHaveLength(4);
    expect(headings(collapsed).map(({ key }) => key)).toEqual(
      headings(expanded).map(({ key }) => key),
    );
    expect(new Set(headings(collapsed).map(({ key }) => key)).size).toBe(2);
    expect(headings(collapsed)[0]).toMatchObject({ collapsed: true, dot: "attention" });
    expect(
      collapsed.flatMap((row) => (row.type === "v2-thread" ? [row.item.thread.id] : [])),
    ).toEqual([pinned!.id]);
  });
});

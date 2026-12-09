import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scopedThreadKey } from "../environment/scoped.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { threadKey } from "./entities.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
} from "./threadList.ts";
import { resolveListedAncestorThreadRef } from "./threadShell.ts";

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

  it("hides remote delegated children under delegatedUnderParent and reveals a collapsed ancestor row", () => {
    const remoteEnv = EnvironmentId.make("environment-2");
    const settledParent = { ...settledOpen!, settledOverride: "settled" as const };
    const remoteChild = {
      ...active!,
      environmentId: remoteEnv,
      id: ThreadId.make("remote-delegated-child"),
      title: "Run remote Linux verification",
      delegatedFrom: {
        environmentId: settledParent.environmentId,
        threadId: settledParent.id,
        title: settledParent.title,
      },
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("remote-delegated-child"),
      },
    };
    const delegatedUnderParent = new Set([
      threadKey({ environmentId: remoteChild.environmentId, threadId: remoteChild.id }),
    ]);
    const threads = [settledParent, active!, remoteChild];
    const selectedThreadKey = scopedThreadKey(
      resolveListedAncestorThreadRef(
        { environmentId: remoteChild.environmentId, threadId: remoteChild.id },
        threads,
      ),
    );

    expect(
      getThreadListV2OrderedSection({
        threads,
        section: "active",
        now: NOW,
        delegatedUnderParent,
      }).map((thread) => thread.id),
    ).toEqual([active!.id]);

    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      delegatedUnderParent,
      searchQuery: "",
      now: NOW,
      settledShelfExpanded: false,
      selectedThreadKey,
    });
    expect(layout.items.map((item) => item.thread.id)).toEqual([active!.id, settledParent.id]);
    expect(
      buildThreadListV2Items({
        threads,
        environmentId: null,
        delegatedUnderParent,
        searchQuery: "remote Linux",
        now: NOW,
      }).items,
    ).toEqual([]);
  });
});

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectMemoryId,
  type ProjectMemoryAuditSuggestion,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildAuditApplyActions,
  computeMemoryAuditReminder,
  computeMemoryUsageState,
  defaultSelectedAuditSuggestionIds,
} from "./projectContextMemory.logic";

const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");

describe("projectContextMemory.logic", () => {
  it("flags unpinned active memories idle for >= 30 days as cold while protecting L0 pinned entries", () => {
    const coldL1 = computeMemoryUsageState(
      {
        status: "active",
        pinned: false,
        hitCount: 0,
        lastUsedAt: null,
        updatedAt: IsoDateTime.make("2026-11-10T12:00:00.000Z"),
      },
      NOW_MS,
    );
    expect(coldL1.isCold).toBe(true);
    expect(coldL1.idleDays).toBe(40);
    expect(coldL1.hasEverBeenRead).toBe(false);

    const oldPinnedL0 = computeMemoryUsageState(
      {
        status: "active",
        pinned: true,
        hitCount: 0,
        lastUsedAt: null,
        updatedAt: IsoDateTime.make("2026-11-01T12:00:00.000Z"),
      },
      NOW_MS,
    );
    expect(oldPinnedL0.isCold).toBe(false);

    const warmL1 = computeMemoryUsageState(
      {
        status: "active",
        pinned: false,
        hitCount: NonNegativeInt.make(4),
        lastUsedAt: IsoDateTime.make("2026-12-18T12:00:00.000Z"),
        updatedAt: IsoDateTime.make("2026-10-01T12:00:00.000Z"),
      },
      NOW_MS,
    );
    expect(warmL1.isCold).toBe(false);
    expect(warmL1.idleDays).toBe(2);
    expect(warmL1.hasEverBeenRead).toBe(true);
  });

  it("triggers gentle audit reminder only when active count > 20 or audit interval > 14 days", () => {
    const freshMemories = Array.from({ length: 5 }, () => ({
      createdAt: IsoDateTime.make("2026-12-15T12:00:00.000Z"),
    }));
    expect(
      computeMemoryAuditReminder({
        activeMemories: freshMemories,
        lastMemoryAuditAt: null,
        nowMs: NOW_MS,
      }).shouldRemind,
    ).toBe(false);

    const overThresholdMemories = Array.from({ length: 21 }, () => ({
      createdAt: IsoDateTime.make("2026-12-19T12:00:00.000Z"),
    }));
    const countReminder = computeMemoryAuditReminder({
      activeMemories: overThresholdMemories,
      lastMemoryAuditAt: "2026-12-19T12:00:00.000Z",
      nowMs: NOW_MS,
    });
    expect(countReminder.shouldRemind).toBe(true);
    expect(countReminder.overCountThreshold).toBe(true);
    expect(countReminder.overdueByAge).toBe(false);

    const overdueReminder = computeMemoryAuditReminder({
      activeMemories: freshMemories,
      lastMemoryAuditAt: "2026-12-01T12:00:00.000Z",
      nowMs: NOW_MS,
    });
    expect(overdueReminder.shouldRemind).toBe(true);
    expect(overdueReminder.overdueByAge).toBe(true);
    expect(overdueReminder.daysSinceLastAudit).toBe(19);

    const neverAuditedOldReminder = computeMemoryAuditReminder({
      activeMemories: [{ createdAt: IsoDateTime.make("2026-11-25T12:00:00.000Z") }],
      lastMemoryAuditAt: null,
      nowMs: NOW_MS,
    });
    expect(neverAuditedOldReminder.shouldRemind).toBe(true);
    expect(neverAuditedOldReminder.overdueByAge).toBe(true);
  });

  it("pre-selects reversible archive/merge suggestions, leaves delete unchecked, and builds apply payloads", () => {
    const m1 = ProjectMemoryId.make("pmem_1");
    const m2 = ProjectMemoryId.make("pmem_2");
    const m3 = ProjectMemoryId.make("pmem_3");
    const m4 = ProjectMemoryId.make("pmem_4");
    const suggestions: ReadonlyArray<ProjectMemoryAuditSuggestion> = [
      { id: "audit_1", kind: "archive", memoryId: m1, reason: "Cold entry" },
      {
        id: "audit_2",
        kind: "merge",
        sourceMemoryIds: [m2, m3],
        mergedCategory: "convention",
        mergedTitle: "Combined rule",
        mergedContent: "Merged details",
        mergedPinned: false,
        reason: "Duplicate topic",
      },
      { id: "audit_3", kind: "delete", memoryId: m4, reason: "Empty test stub" },
    ];

    const defaults = defaultSelectedAuditSuggestionIds(suggestions);
    expect([...defaults]).toEqual(["audit_1", "audit_2"]);

    const actions = buildAuditApplyActions(suggestions, defaults);
    expect(actions).toEqual([
      { kind: "archive", memoryId: m1 },
      {
        kind: "merge",
        sourceMemoryIds: [m2, m3],
        category: "convention",
        title: "Combined rule",
        content: "Merged details",
        pinned: false,
      },
    ]);
  });
});

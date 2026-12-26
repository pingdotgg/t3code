import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  resolveThreadArrangementDrop,
  threadArrangementDropModel,
  threadDropSteps,
} from "./threadDrop.ts";
import { generateSpreadPinOrderKeys } from "./threadSort.ts";

const [key1, key2, key3, key4] = generateSpreadPinOrderKeys(4) as [string, string, string, string];

const group = { id: "g", name: "Launch" };

function pinned(id: string, pinOrderKey: string, grouped = false): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    title: id,
    createdAt: "2026-04-10T00:00:00.000Z",
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    pinnedAt: "2026-04-10T00:00:00.000Z",
    pinOrderKey,
    activeOrderKey: null,
    settledOverride: null,
    ...(grouped ? { group } : {}),
  };
  return thread as EnvironmentThreadShell;
}

function drop(threads: readonly EnvironmentThreadShell[], activeKey: string, overKey: string) {
  const model = threadArrangementDropModel({
    sections: { pinned: threads, active: [], snoozed: null, settled: [] },
    activeGrouped: true,
    allThreads: threads,
  });
  const result = resolveThreadArrangementDrop({
    model,
    activeKey,
    overKey,
    activeAutoSorted: false,
    activeGrouped: true,
    reorderableKeys: new Set(threads.map((thread) => `env:${thread.id}`)),
    configLoaded: () => true,
    groupsEnabled: () => true,
  });
  if (result?.kind !== "plan") return null;
  const steps = threadDropSteps(result.planned, model.threadByKey);
  return {
    before: result.before,
    group: result.group?.id ?? null,
    steps: steps?.map((step) =>
      step.kind === "group"
        ? `group ${step.thread.id} ${step.group?.id ?? "none"}`
        : `${step.kind} ${step.thread.id}`,
    ),
  };
}

describe("Arrange threads drops", () => {
  const threads = [
    pinned("a", key1, true),
    pinned("b", key2, true),
    pinned("c", key3),
    pinned("d", key4),
  ];

  it("lists each group under one heading", () => {
    const model = threadArrangementDropModel({
      sections: { pinned: threads, active: [], snoozed: null, settled: [] },
      activeGrouped: true,
      allThreads: threads,
    });
    expect(
      model.rows.map((row) => (row.kind === "thread" && row.grouped ? `  ${row.key}` : row.key)),
    ).toEqual([
      "pinned",
      "group:pinned:g",
      "  env:a",
      "  env:b",
      "env:c",
      "env:d",
      "active",
      "settled",
    ]);
  });

  it("joins the group a thread is dropped into", () => {
    expect(drop(threads, "env:c", "env:b")).toEqual({
      before: "env:b",
      group: "g",
      steps: ["reorder c", "group c g"],
    });
  });

  it("leaves the group when dropped outside it", () => {
    expect(drop(threads, "env:b", "env:d")).toEqual({
      before: null,
      group: null,
      steps: ["reorder b", "group b none"],
    });
  });

  it("moves a group heading with its members", () => {
    expect(drop(threads, "group:pinned:g", "env:d")).toEqual({
      before: null,
      group: "g",
      steps: ["reorder a", "reorder b"],
    });
  });

  it("lets the last member leave its group", () => {
    const alone = [pinned("a", key1, true), pinned("c", key3)];
    expect(drop(alone, "env:a", "env:c")).toEqual({
      before: null,
      group: null,
      steps: ["reorder a", "group a none"],
    });
  });

  it("drops on a header into that header's section from below", () => {
    const settled = { ...pinned("s", key4), pinnedAt: null, pinOrderKey: null };
    const model = threadArrangementDropModel({
      sections: { pinned: threads, active: [], snoozed: null, settled: [settled] },
      activeGrouped: true,
      allThreads: [...threads, settled],
    });
    const result = resolveThreadArrangementDrop({
      model,
      activeKey: "env:s",
      overKey: "active",
      activeAutoSorted: false,
      activeGrouped: true,
      reorderableKeys: new Set(["env:s"]),
      configLoaded: () => true,
      groupsEnabled: () => true,
    });
    expect(result?.kind === "plan" ? result.planned.plan.kind : result?.kind).toBe("move-active");
  });

  it("drops on the Active header below the groups Active lists first", () => {
    const settled = { ...pinned("s", key4), pinnedAt: null, pinOrderKey: null };
    const grouped = {
      ...pinned("x", key1, true),
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: key1,
    };
    const model = threadArrangementDropModel({
      sections: { pinned: [], active: [grouped], snoozed: null, settled: [settled] },
      activeGrouped: true,
      allThreads: [grouped, settled],
    });
    const result = resolveThreadArrangementDrop({
      model,
      activeKey: "env:s",
      overKey: "active",
      activeAutoSorted: false,
      activeGrouped: true,
      reorderableKeys: new Set(["env:s", "env:x"]),
      configLoaded: () => true,
      groupsEnabled: () => true,
    });
    expect(result?.kind === "plan" ? result.planned.plan.kind : result?.kind).toBe("move-active");
  });

  it("keeps a Pinned thread dropped on the Active header out of Active's groups", () => {
    const grouped = {
      ...pinned("x", key1, true),
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: key1,
    };
    const loose = { ...pinned("y", key2), pinnedAt: null, pinOrderKey: null, activeOrderKey: key2 };
    const pin = pinned("p", key3);
    const model = threadArrangementDropModel({
      sections: { pinned: [pin], active: [grouped, loose], snoozed: null, settled: [] },
      activeGrouped: true,
      allThreads: [pin, grouped, loose],
    });
    const result = resolveThreadArrangementDrop({
      model,
      activeKey: "env:p",
      overKey: "active",
      activeAutoSorted: false,
      activeGrouped: true,
      reorderableKeys: new Set(["env:p", "env:x", "env:y"]),
      configLoaded: () => true,
      groupsEnabled: () => true,
    });
    expect(result?.section).toBe("active");
    expect(result?.group ?? null).toBe(null);
  });
});

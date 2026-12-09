import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { orderThreadsForList, reorderableThreads } from "./threadListOrder.logic";

type Orderable = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "updatedAt" | "latestUserMessageAt" | "latestRun"
>;

function shell(
  id: string,
  createdAt: string,
  activity: { latestUserMessageAt?: string | null; completedAt?: string } = {},
): Orderable {
  return {
    id,
    environmentId: "env",
    createdAt,
    updatedAt: createdAt,
    latestUserMessageAt: activity.latestUserMessageAt ?? null,
    latestRun:
      activity.completedAt === undefined
        ? null
        : { requestedAt: createdAt, startedAt: createdAt, completedAt: activity.completedAt },
  } as unknown as Orderable;
}

const old = shell("old", "2026-03-01T00:00:00.000Z", {
  completedAt: "2026-03-09T11:00:00.000Z",
});
const middle = shell("middle", "2026-03-05T00:00:00.000Z", {
  latestUserMessageAt: "2026-03-08T00:00:00.000Z",
});
const fresh = shell("fresh", "2026-03-07T00:00:00.000Z");

describe("orderThreadsForList", () => {
  it("orders by creation, newest first", () => {
    expect(orderThreadsForList([old, fresh, middle], "created").map((t) => t.id)).toEqual([
      "fresh",
      "middle",
      "old",
    ]);
  });

  it("orders by latest activity, a finished run included, newest first", () => {
    expect(orderThreadsForList([fresh, middle, old], "activity").map((t) => t.id)).toEqual([
      "old",
      "middle",
      "fresh",
    ]);
  });

  it("breaks ties by id, by code point, so every client shows the same order", () => {
    const a = shell("a", "2026-03-01T00:00:00.000Z");
    const b = shell("b", "2026-03-01T00:00:00.000Z");
    // Upper case sorts before lower case by code point, unlike a locale comparison.
    const upper = shell("B", "2026-03-01T00:00:00.000Z");
    for (const order of ["created", "activity"] as const) {
      expect(orderThreadsForList([b, a], order).map((t) => t.id)).toEqual(["a", "b"]);
      expect(orderThreadsForList([a, upper], order).map((t) => t.id)).toEqual(["B", "a"]);
    }
  });

  it("puts a thread with no valid time last", () => {
    const broken = { ...shell("broken", "not a date"), updatedAt: "also not a date" };
    for (const order of ["created", "activity"] as const) {
      expect(orderThreadsForList([broken, old, fresh], order).at(-1)?.id).toBe("broken");
    }
  });
});

describe("reorderableThreads", () => {
  const visible = [old, middle];

  it("lets rows be dragged only in the default order with no filter", () => {
    expect(reorderableThreads(visible, { filtering: false, order: "manual" })).toBe(visible);
  });

  it("allows no drag while a filter hides rows or an order is applied", () => {
    // Order keys come from neighbours; a sorted or filtered list would write wrong keys.
    expect(reorderableThreads(visible, { filtering: true, order: "manual" })).toEqual([]);
    expect(reorderableThreads(visible, { filtering: false, order: "created" })).toEqual([]);
    expect(reorderableThreads(visible, { filtering: false, order: "activity" })).toEqual([]);
  });
});

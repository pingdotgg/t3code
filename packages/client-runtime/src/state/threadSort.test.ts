import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  activeThreadSortKey,
  generateSpreadPinOrderKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
  resolveSettledThreadTimestamp,
  sortActiveThreadsByOrderKey,
  sortSettledThreads,
  sortThreads,
  type SettledThreadTimestampInput,
  type ThreadSortInput,
} from "./threadSort.ts";

type TestThread = { readonly id: string } & ThreadSortInput;

function makeThread(overrides: Partial<TestThread> = {}): TestThread {
  return {
    id: "thread-1",
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    messages: [],
    latestUserMessageAt: null,
    ...overrides,
  };
}

describe("resolveSettledThreadTimestamp", () => {
  it("prefers the persisted settlement stamp over later activity", () => {
    expect(
      resolveSettledThreadTimestamp({
        settledAt: "2026-03-09T10:00:00.000Z",
        latestUserMessageAt: "2026-03-09T11:00:00.000Z",
        latestRun: null,
        updatedAt: "2026-03-09T12:00:00.000Z",
      }),
    ).toBe("2026-03-09T10:00:00.000Z");
  });
});

describe("sortSettledThreads", () => {
  const settled = (input: {
    id: string;
    settledAt?: string | null;
    latestUserMessageAt?: string | null;
    latestRun?: SettledThreadTimestampInput["latestRun"];
    updatedAt?: string;
  }) => ({
    id: input.id,
    settledAt: input.settledAt ?? null,
    latestUserMessageAt: input.latestUserMessageAt ?? null,
    latestRun: input.latestRun ?? null,
    updatedAt: input.updatedAt ?? "2026-03-09T09:00:00.000Z",
  });

  it("counts a turn completion as activity for auto-settled threads", () => {
    const sorted = sortSettledThreads([
      settled({ id: "message-only", latestUserMessageAt: "2026-03-09T10:04:00.000Z" }),
      settled({
        id: "completed-later",
        latestUserMessageAt: "2026-03-09T10:00:00.000Z",
        latestRun: {
          runId: RunId.make("run-1"),
          status: "completed",
          assistantMessageId: null,
          requestedAt: "2026-03-09T10:00:00.000Z",
          startedAt: "2026-03-09T10:00:00.000Z",
          completedAt: "2026-03-09T10:30:00.000Z",
        },
      }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual(["completed-later", "message-only"]);
  });
});

describe("sortThreads", () => {
  it.each(["updated_at"] as const)(
    "preserves references, input order and descending id ties for %s",
    (sortOrder) => {
      const threads = Object.freeze([
        makeThread({ id: "a" }),
        makeThread({ id: "z" }),
        makeThread({ id: "invalid-a", createdAt: "invalid", updatedAt: "invalid" }),
        makeThread({ id: "invalid-z", createdAt: "invalid", updatedAt: "invalid" }),
      ]);
      const sorted = sortThreads(threads, sortOrder);
      expect(sorted).toEqual([threads[1], threads[0], threads[3], threads[2]]);
      expect(sorted[0]).toBe(threads[1]);
      expect(threads[0]?.id).toBe("a");
    },
  );

  it("orders last user message by what the user wrote, not agent messages in the user role", () => {
    const sorted = sortThreads(
      [
        makeThread({
          id: "agent-posted",
          latestUserAuthoredMessageAt: "2026-03-09T10:00:00.000Z",
          latestUserMessageAt: "2026-03-09T10:30:00.000Z",
        }),
        makeThread({
          id: "user-wrote",
          latestUserAuthoredMessageAt: "2026-03-09T10:10:00.000Z",
          latestUserMessageAt: "2026-03-09T10:10:00.000Z",
        }),
      ],
      "updated_at",
    );

    expect(sorted.map((thread) => thread.id)).toEqual(["user-wrote", "agent-posted"]);
  });
});

describe("planPinnedReorder with hidden rows", () => {
  it("materializes keyless rows without overwriting hidden slots", () => {
    const reserved = generateSpreadPinOrderKeys(6);
    const keysById = new Map<string, string | null>([
      ["a", null],
      ["b", null],
      ["c", null],
      ...reserved.map((key, i) => [`hidden-${i}`, key] as const),
    ]);
    const assignments = planPinnedReorder({ orderedIds: ["c", "a", "b"], keysById, movedId: "c" });
    expect(assignments.map(({ id }) => id)).toEqual(["c", "a", "b"]);
    const keys = assignments.map(({ orderKey }) => orderKey);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => !reserved.includes(key))).toBe(true);
  });
});

describe("generateSpreadPinOrderKeys", () => {
  it.each([1, 676])("leaves unique, insertable keys for %i threads", (count) => {
    const keys = generateSpreadPinOrderKeys(count);
    expect(keys).toHaveLength(count);
    expect(new Set(keys).size).toBe(count);
    expect([...keys].sort()).toEqual(keys);
    for (let index = 0; index < keys.length; index += 1) {
      const before = keys[index - 1] ?? null;
      const after = keys[index]!;
      expect(after).toMatch(/^[a-z]*[b-z]$/);
      const between = pinOrderKeyBetween(before, after);
      expect(between).not.toBeNull();
      expect(between! < after).toBe(true);
      if (before !== null) expect(between! > before).toBe(true);
    }
  });
});

describe("sortActiveThreadsByOrderKey", () => {
  it("keeps new and reopened threads ahead of the saved order", () => {
    const sorted = sortActiveThreadsByOrderKey([
      {
        id: "arranged-first",
        createdAt: "2026-03-09T09:00:00.000Z",
        activeOrderKey: "f",
      },
      {
        id: "new",
        createdAt: "2026-03-09T11:00:00.000Z",
        activeOrderKey: null,
      },
      {
        id: "arranged-last",
        createdAt: "2026-03-09T12:00:00.000Z",
        unsettledAt: "2026-03-09T13:00:00.000Z",
        activeOrderKey: "t",
      },
      {
        id: "reopened",
        createdAt: "2026-03-01T09:00:00.000Z",
        unsettledAt: "2026-03-09T12:00:00.000Z",
      },
    ]);
    expect(sorted.map((thread) => thread.id)).toEqual([
      "reopened",
      "new",
      "arranged-first",
      "arranged-last",
    ]);
  });

  it("places an arranged thread between unarranged ones without arranging them", () => {
    const newer = { id: "newer", createdAt: "2026-03-09T12:00:00.000Z" };
    const older = { id: "older", createdAt: "2026-03-09T10:00:00.000Z", unsettledAt: null };
    const arranged = {
      id: "arranged",
      createdAt: "2026-03-01T09:00:00.000Z",
      activeOrderKey: pinOrderKeyBetween(activeThreadSortKey(newer), activeThreadSortKey(older)),
    };
    const brandNew = { id: "brand-new", createdAt: "2026-03-10T09:00:00.000Z" };
    const saved = { id: "saved", createdAt: "2026-03-11T09:00:00.000Z", activeOrderKey: "b" };
    expect(
      sortActiveThreadsByOrderKey([saved, older, arranged, newer, brandNew]).map(
        (thread) => thread.id,
      ),
    ).toEqual(["brand-new", "newer", "arranged", "older", "saved"]);
  });

  it("keeps an active group in place when its oldest reopened member settles", () => {
    const scheduled = { id: "scheduled", name: "Scheduled" };
    const other = { id: "other", name: "Other" };
    const first = {
      id: "first",
      createdAt: "2026-10-24T12:00:00.000Z",
      unsettledAt: "2026-12-14T05:17:00.000Z",
      group: scheduled,
    };
    const second = {
      id: "second",
      createdAt: "2026-11-01T19:00:00.000Z",
      unsettledAt: "2026-12-14T06:00:00.000Z",
      group: scheduled,
    };
    const third = {
      id: "third",
      createdAt: "2026-12-13T08:00:00.000Z",
      unsettledAt: null,
      group: scheduled,
    };
    const middle = {
      id: "middle",
      createdAt: "2026-12-12T18:00:00.000Z",
      unsettledAt: null,
      group: other,
    };

    // Before settling: Scheduled sits above Other via first.unsettledAt.
    expect(
      sortActiveThreadsByOrderKey([first, second, third, middle]).map((thread) => thread.id),
    ).toEqual(["first", "second", "third", "middle"]);

    // When first settles and keeps its unsettledAt, Scheduled stays above Other.
    const settledPreserved = { ...first, settledOverride: "settled" as const };
    expect(
      sortActiveThreadsByOrderKey([second, third, middle], undefined, [
        settledPreserved,
        second,
        third,
        middle,
      ]).map((thread) => thread.id),
    ).toEqual(["second", "third", "middle"]);

    // Even against an older server that cleared first.unsettledAt on settle, remaining
    // active members' unsettledAt keeps Scheduled above Other instead of dropping to Nov 1.
    const settledCleared = {
      ...first,
      settledOverride: "settled" as const,
      unsettledAt: null,
    };
    expect(
      sortActiveThreadsByOrderKey([second, third, middle], undefined, [
        settledCleared,
        second,
        third,
        middle,
      ]).map((thread) => thread.id),
    ).toEqual(["second", "third", "middle"]);
  });

  it("does not lift a group whose settled oldest member had no unsettledAt", () => {
    const groupA = { id: "a", name: "A" };
    const groupB = { id: "b", name: "B" };
    const origin = {
      id: "origin",
      createdAt: "2026-06-01T09:00:00.000Z",
      unsettledAt: null,
      settledOverride: "settled" as const,
      group: groupA,
    };
    const child = {
      id: "child",
      createdAt: "2026-06-01T11:00:00.000Z",
      unsettledAt: null,
      group: groupA,
    };
    const between = {
      id: "between",
      createdAt: "2026-06-01T10:00:00.000Z",
      unsettledAt: null,
      group: groupB,
    };

    expect(
      sortActiveThreadsByOrderKey([child, between], undefined, [origin, child, between]).map(
        (thread) => thread.id,
      ),
    ).toEqual(["between", "child"]);
  });

  it("keeps a dragged-up group's floor when its oldest member settles without breaking internal reorders", () => {
    const groupA = { id: "a", name: "A" };
    const groupB = { id: "b", name: "B" };
    const newer = { id: "newer", createdAt: "2026-06-05T10:00:00.000Z", group: groupB };
    const topKey = pinOrderKeyBetween(null, activeThreadSortKey(newer))!;
    const secondKey = pinOrderKeyBetween(topKey, activeThreadSortKey(newer))!;
    const settledFirst = {
      id: "first",
      createdAt: "2026-06-01T09:00:00.000Z",
      settledOverride: "settled" as const,
      activeOrderKey: null,
      activeOrderAt: null,
      group: groupA,
    };
    const draggedSecond = {
      id: "second",
      createdAt: "2026-06-02T09:00:00.000Z",
      activeOrderKey: secondKey,
      activeOrderAt: "2026-06-06T09:00:00.000Z",
      group: groupA,
    };
    const addedThird = {
      id: "third",
      createdAt: "2026-06-07T09:00:00.000Z",
      activeOrderKey: null,
      activeOrderAt: null,
      group: groupA,
    };

    // Dragged-up group keeps new unkeyed members above `newer` even after `first` settles.
    expect(
      sortActiveThreadsByOrderKey([draggedSecond, addedThird, newer], undefined, [
        settledFirst,
        draggedSecond,
        addedThird,
        newer,
      ]).map((thread) => thread.id),
    ).toEqual(["second", "third", "newer"]);

    // An internal move-down (second moved below third) stays below third after `first` settles.
    const movedDownKey = pinOrderKeyBetween(activeThreadSortKey(settledFirst), null)!;
    const movedSecond = {
      id: "second",
      createdAt: "2026-06-02T09:00:00.000Z",
      activeOrderKey: movedDownKey,
      activeOrderAt: "2026-06-04T09:00:00.000Z",
      group: groupA,
    };
    const unmovedThird = {
      id: "third",
      createdAt: "2026-06-03T09:00:00.000Z",
      activeOrderKey: null,
      activeOrderAt: null,
      group: groupA,
    };
    expect(
      sortActiveThreadsByOrderKey([movedSecond, unmovedThird], undefined, [
        settledFirst,
        movedSecond,
        unmovedThird,
      ]).map((thread) => thread.id),
    ).toEqual(["third", "second"]);
  });
});

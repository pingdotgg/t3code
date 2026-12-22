import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  computeThreadMoveAvailability,
  createThreadMovePlanner,
  type OrderRow,
} from "./threadOrder";

function makeRow(id: string, environmentId: string, key: string | null, pinned: boolean): OrderRow {
  return {
    id: id as OrderRow["id"],
    environmentId: environmentId as OrderRow["environmentId"],
    pinOrderKey: pinned ? key : null,
    activeOrderKey: pinned ? null : key,
    createdAt: "2026-01-01T00:00:00.000Z",
    unsettledAt: "2026-01-01T00:00:00.000Z",
    pinnedAt: pinned ? "2026-01-01T00:00:00.000Z" : null,
    runtime: null,
    blockedOnThreadWait: false,
    remoteWorking: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    latestRun: null,
  };
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const KEY_POOL = [
  "a",
  "b",
  "ba",
  "bb",
  "c",
  "d",
  "ca",
  "cb",
  "da",
  "db",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
  "m",
  "n",
  "o",
  "p",
  "q",
  "r",
  "s",
  "t",
  "u",
  "v",
  "w",
  "x",
  "y",
  "z",
  null,
];

function referenceAvailability(
  ordered: readonly OrderRow[],
  allThreads: readonly OrderRow[],
  writable: ReadonlySet<EnvironmentId>,
) {
  const planner = createThreadMovePlanner({
    ordered,
    allThreads,
    section: "pinned",
    reorderableEnvironmentIds: writable,
  });
  const answers = new Map<string, { canMoveUp: boolean; canMoveDown: boolean }>();
  for (const row of ordered) {
    const movedId = `${row.environmentId}:${row.id}`;
    answers.set(movedId, {
      canMoveUp: planner(movedId, "up") !== null,
      canMoveDown: planner(movedId, "down") !== null,
    });
  }
  return answers;
}

function randomCase(rng: () => number) {
  const rowCount = 1 + Math.floor(rng() * 9);
  const rows: OrderRow[] = [];
  let group: OrderRow["group"];
  for (let index = 0; index < rowCount; index += 1) {
    const environment = rng() < 0.75 ? "env-w" : "env-x";
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `t:${index}` : `t${index}`;
    // The list keeps a group's members together, so groups arrive as contiguous runs.
    const roll = rng();
    if (roll < 0.3) group = { id: `g${index}`, name: `Group ${index}` };
    else if (roll < 0.6) group = undefined;
    const row = makeRow(id, environment, key, true);
    rows.push(group ? { ...row, group } : row);
  }
  const hidden: OrderRow[] = [];
  const hiddenCount = Math.floor(rng() * 4);
  for (let index = 0; index < hiddenCount; index += 1) {
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `h:${index}` : `h${index}`;
    hidden.push(makeRow(id, rng() < 0.75 ? "env-w" : "env-x", key, true));
  }
  return { ordered: rows, allThreads: [...rows, ...hidden] };
}

const WRITABLE = new Set<EnvironmentId>(["env-w" as EnvironmentId]);

describe("computeThreadMoveAvailability matches the reference planner", () => {
  it("agrees across randomized sections (keys, holes, non-writable rows, hidden keys, groups)", () => {
    for (let seed = 1; seed <= 4_000; seed += 1) {
      const rng = makeRng(seed);
      const { ordered, allThreads } = randomCase(rng);
      const batch = computeThreadMoveAvailability({
        ordered,
        allThreads,
        section: "pinned",
        reorderableEnvironmentIds: WRITABLE,
      });
      const reference = referenceAvailability(ordered, allThreads, WRITABLE);
      for (const [id, answer] of reference) {
        expect(
          batch.get(id) ?? { canMoveUp: false, canMoveDown: false },
          `seed ${seed} row ${id} ordered=${ordered
            .map((row) => `${row.id}:${row.pinOrderKey ?? "-"}:${row.environmentId}`)
            .join(",")}`,
        ).toEqual(answer);
      }
    }
  });

  it("never steps across a group's Working heading", () => {
    const group = { id: "g1", name: "Group" };
    const member = (id: string, key: string, working: boolean): OrderRow => ({
      ...makeRow(id, "env-w", key, true),
      group,
      runtime: { status: working ? "running" : "idle" } as OrderRow["runtime"],
    });
    // Stored order: two idle members, then a quietly working one the list folds last.
    const rows = [member("i1", "a", false), member("i2", "b", false), member("w1", "c", true)];
    const planner = createThreadMovePlanner({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      respectWorkingBoundaries: true,
    });
    // Within the rows above the heading a step still swaps visibly...
    expect(planner("env-w:i1", "down")).not.toBeNull();
    // ...but crossing the heading would only swap stored places the partition undoes.
    expect(planner("env-w:i2", "down")).toBeNull();
    expect(planner("env-w:w1", "up")).toBeNull();
    const batch = computeThreadMoveAvailability({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      respectWorkingBoundaries: true,
    });
    expect(batch.get("env-w:i2")).toEqual({ canMoveUp: true, canMoveDown: false });
    expect(batch.get("env-w:w1")).toEqual({ canMoveUp: false, canMoveDown: false });
  });

  it("steps to the nearest drawn neighbor when stored order interleaves segments", () => {
    const group = { id: "g2", name: "Mixed" };
    const member = (id: string, key: string, working: boolean): OrderRow => ({
      ...makeRow(id, "env-w", key, true),
      group,
      runtime: { status: working ? "running" : "idle" } as OrderRow["runtime"],
    });
    // Stored idleA, working, idleB draws as idleA, idleB, then the Working heading.
    const rows = [member("i1", "a", false), member("w1", "b", true), member("i2", "c", false)];
    const planner = createThreadMovePlanner({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      respectWorkingBoundaries: true,
    });
    expect(planner("env-w:i1", "down")).not.toBeNull();
    expect(planner("env-w:i2", "up")).not.toBeNull();
    // The folded row has no drawn neighbor on either side within its segment.
    expect(planner("env-w:w1", "up")).toBeNull();
    expect(planner("env-w:w1", "down")).toBeNull();
    const batch = computeThreadMoveAvailability({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      respectWorkingBoundaries: true,
    });
    expect(batch.get("env-w:i1")?.canMoveDown).toBe(true);
    expect(batch.get("env-w:i2")?.canMoveUp).toBe(true);
    expect(batch.get("env-w:w1")).toEqual({ canMoveUp: false, canMoveDown: false });
  });

  it("keeps plain stored-order steps for a flat sheet that draws no heading", () => {
    const group = { id: "g3", name: "Flat" };
    const member = (id: string, key: string, working: boolean): OrderRow => ({
      ...makeRow(id, "env-w", key, true),
      group,
      runtime: { status: working ? "running" : "idle" } as OrderRow["runtime"],
    });
    const rows = [member("i1", "a", false), member("w1", "b", true), member("i2", "c", false)];
    const planner = createThreadMovePlanner({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
    });
    // No heading row is drawn, so the stored neighbor is the displayed neighbor.
    expect(planner("env-w:i1", "down")).not.toBeNull();
    expect(planner("env-w:w1", "up")).not.toBeNull();
    expect(planner("env-w:w1", "down")).not.toBeNull();
  });

  it("resolves group edges from the displayed partition", () => {
    const group = { id: "g4", name: "Partitioned" };
    const member = (id: string, key: string, working: boolean, withGroup = true): OrderRow => ({
      ...makeRow(id, "env-w", key, true),
      ...(withGroup ? { group } : {}),
      runtime: { status: working ? "running" : "idle" } as OrderRow["runtime"],
    });
    // Stored [X, W, I, Y] draws [X, I, Working, W, Y] with Working expanded.
    const rows = [
      member("x", "a", false, false),
      member("w", "b", true),
      member("i", "c", false),
      member("y", "d", false, false),
    ];
    const planner = createThreadMovePlanner({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      respectWorkingBoundaries: true,
    });
    // Displayed inner edges cross the heading: no visible change.
    expect(planner("env-w:i", "down")).toBeNull();
    expect(planner("env-w:w", "up")).toBeNull();
    // Displayed outer edges move the whole group, anchored on its stored leader.
    expect(planner("env-w:w", "down")).not.toBeNull();
    expect(planner("env-w:i", "up")).not.toBeNull();
    const batch = computeThreadMoveAvailability({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      respectWorkingBoundaries: true,
    });
    expect(batch.get("env-w:i")).toEqual({ canMoveUp: true, canMoveDown: false });
    expect(batch.get("env-w:w")).toEqual({ canMoveUp: false, canMoveDown: true });
  });

  it("locks every row while a pending reorder is in flight", () => {
    const rows = [makeRow("t0", "env-w", "a", true), makeRow("t1", "env-w", "c", true)];
    const pending = {
      section: "pinned" as const,
      orderedIds: ["env-w:t1", "env-w:t0"],
      before: new Map(),
      assignments: new Map(),
      confirmed: new Set<string>(),
      commandsComplete: false,
    };
    const batch = computeThreadMoveAvailability({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      pendingOrder: pending,
    });
    expect(batch.size).toBe(0);
  });
});

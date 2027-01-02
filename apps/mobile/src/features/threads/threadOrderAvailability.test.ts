import { describe, expect, it } from "vite-plus/test";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";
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

  it("moves a pin between two with the same key while another pin's machine is offline", () => {
    const input = {
      ordered: [
        makeRow("a", "env-w", "g", true),
        makeRow("b", "env-v", "g", true),
        makeRow("moved", "env-w", "m", true),
        makeRow("offline", "env-x", "t", true),
      ],
      section: "pinned" as const,
      reorderableEnvironmentIds: new Set(["env-w", "env-v"] as EnvironmentId[]),
    };
    const assignments = createThreadMovePlanner(input)("env-w:moved", "up") ?? [];
    const keys = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
    const saved = input.ordered.map((row) => ({
      ...row,
      pinOrderKey: keys.get(`${row.environmentId}:${row.id}`) ?? row.pinOrderKey ?? null,
    }));
    expect(sortPinnedThreadsByOrderKey(saved).map((row) => row.id)).toEqual([
      "a",
      "moved",
      "b",
      "offline",
    ]);
    expect(keys.has("env-x:offline")).toBe(false);
    expect(computeThreadMoveAvailability(input).get("env-w:moved")?.canMoveUp).toBe(true);
  });

  it("moves a pin between two with the same key below a group with an unarranged member", () => {
    const group = { id: "group", name: "Group" };
    const ordered = [
      { ...makeRow("lead", "env-w", "j", true), group },
      { ...makeRow("member", "env-w", null, true), group },
      makeRow("a", "env-w", "m", true),
      makeRow("b", "env-v", "m", true),
      makeRow("moved", "env-w", "t", true),
    ];
    const plan = createThreadMovePlanner({
      ordered,
      section: "pinned",
      reorderableEnvironmentIds: new Set(["env-w", "env-v"] as EnvironmentId[]),
    });
    const keys = new Map(plan("env-w:moved", "up")?.map(({ id, orderKey }) => [id, orderKey]));
    const saved = ordered.map((row) => ({
      ...row,
      pinOrderKey: keys.get(`${row.environmentId}:${row.id}`) ?? row.pinOrderKey ?? null,
    }));
    expect(adjacentGroupMembers(sortPinnedThreadsByOrderKey(saved)).map((row) => row.id)).toEqual([
      "lead",
      "member",
      "a",
      "moved",
      "b",
    ]);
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

import { describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentId } from "@t3tools/contracts";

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
  allThreads: readonly OrderRow[] | undefined,
  writable: ReadonlySet<EnvironmentId>,
  section: "pinned" | "active" = "pinned",
) {
  const planner = createThreadMovePlanner({
    ordered,
    ...(allThreads === undefined ? {} : { allThreads }),
    section,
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

function randomCase(rng: () => number, pinned = true) {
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
    const row = makeRow(id, environment, key, pinned);
    rows.push(group ? { ...row, group } : row);
  }
  // Context may hold the listed rows, copies of them, or miss some.
  const context = rows.flatMap((row) => {
    const roll = rng();
    return roll < 0.1 ? [] : roll < 0.2 ? [{ ...row }] : [row];
  });
  const hidden: OrderRow[] = [];
  const hiddenCount = Math.floor(rng() * 4);
  for (let index = 0; index < hiddenCount; index += 1) {
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `h:${index}` : `h${index}`;
    hidden.push(makeRow(id, rng() < 0.75 ? "env-w" : "env-x", key, pinned));
  }
  return { ordered: rows, allThreads: rng() < 0.1 ? undefined : [...context, ...hidden] };
}

const WRITABLE = new Set<EnvironmentId>(["env-w" as EnvironmentId]);

describe("computeThreadMoveAvailability matches the reference planner", () => {
  it("agrees across randomized sections (keys, holes, non-writable rows, hidden keys, groups)", () => {
    for (let seed = 1; seed <= 4_000; seed += 1) {
      const rng = makeRng(seed);
      const section = seed % 4 === 0 ? "active" : "pinned";
      const { ordered, allThreads } = randomCase(rng, section === "pinned");
      const batch = computeThreadMoveAvailability({
        ordered,
        ...(allThreads === undefined ? {} : { allThreads }),
        section,
        reorderableEnvironmentIds: WRITABLE,
      });
      const reference = referenceAvailability(ordered, allThreads, WRITABLE, section);
      for (const [id, answer] of reference) {
        expect(
          batch.get(id) ?? { canMoveUp: false, canMoveDown: false },
          `seed ${seed} ${section} row ${id} ordered=${ordered
            .map(
              (row) =>
                `${row.id}:${row.pinOrderKey ?? row.activeOrderKey ?? "-"}:${row.environmentId}`,
            )
            .join(",")}`,
        ).toEqual(answer);
      }
    }
  });

  it("reads only listed rows when no unlisted thread holds a key", () => {
    // Neighbors differ by one leading digit, so every midpoint is found without rounding.
    const ordered = Array.from("bcdefghijklmnopqrstuvwxy", (digit, index) =>
      makeRow(`t${index}`, "env-w", `${digit}n`, false),
    );
    let unlistedIdReads = 0;
    const unlisted = Array.from({ length: 40 }, (_, index) => {
      const row = makeRow(`h${index}`, "env-w", null, false);
      return Object.defineProperty({ ...row }, "id", {
        get: () => {
          unlistedIdReads += 1;
          return row.id;
        },
      });
    });
    let permissionChecks = 0;
    class CountingSet extends Set<EnvironmentId> {
      override has(value: EnvironmentId) {
        permissionChecks += 1;
        return super.has(value);
      }
    }
    const allThreads = [...ordered, ...unlisted];
    // Spread rewrite keys cost one Math.round each.
    const round = vi.spyOn(Math, "round");
    const batch = computeThreadMoveAvailability({
      ordered,
      allThreads,
      section: "active",
      reorderableEnvironmentIds: new CountingSet(WRITABLE),
    });
    const roundings = round.mock.calls.length;
    round.mockRestore();
    expect(roundings, "spread rewrite keys generated while every move fits").toBeLessThan(
      ordered.length,
    );
    expect(permissionChecks, "permission checks beyond the listed rows").toBe(ordered.length);
    expect(unlistedIdReads, "scoped IDs built for unlisted threads").toBe(0);
    expect([...batch.values()]).toEqual([
      ...referenceAvailability(ordered, allThreads, WRITABLE, "active").values(),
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

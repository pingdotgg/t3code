import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { HistoryBlockError, MAX_HISTORY_BLOCK_BYTES } from "./HistoryBlocks.ts";
import { packItemsStep } from "./HistoryItems.ts";
import { packNodesStep } from "./HistoryNodes.ts";

const packers = { nodes: packNodesStep, items: packItemsStep };
const families = ["nodes", "items"] as const;
type Family = (typeof families)[number];

// A skip also spends one step. A database with no eligible rows must yield too.
const MAX_STEPS = (128 * 1024 * 1024) / MAX_HISTORY_BLOCK_BYTES;

export const activationPath = (databasePath: string) => `${databasePath}.pack-history`;

// An opt-in belongs to one database, even if someone later replaces it at the same path.
export const activationKey = (file: FileSystem.File.Info) =>
  file.type === "File" && Option.isSome(file.ino) && file.ino.value > 0n
    ? `v1:${file.dev}:${file.ino.value}:${Option.getOrUndefined(file.uid)}`
    : undefined;

export const packingEnabled = Effect.fn("HistoryPacking.enabled")(function* (databasePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const key = yield* fs.readFileString(activationPath(databasePath)).pipe(Effect.option);
  if (Option.isNone(key)) return false;
  return key.value === activationKey(yield* fs.stat(databasePath));
});

export const packHistory = Effect.fn("HistoryPacking.pack")(function* <E, R>(
  sql: SqlClient.SqlClient,
  checkSpace: Effect.Effect<void, E, R>,
  betweenBlocks?: Effect.Effect<void>,
) {
  const cutoff = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 24 }));
  // An offline rebuild must include runs that aged into eligibility behind a saved cursor.
  const progress = betweenBlocks
    ? yield* sql<{ family: Family; cursor: string }>`
      SELECT family, cursor FROM history_packing_progress WHERE family IN ('nodes', 'items')
    `
    : [];
  const cursors = new Map(progress.map((row) => [row.family, row.cursor]));
  const pending = new Set<Family>(families);
  const packed = { nodes: 0, items: 0 };
  let steps = 0;
  while (pending.size > 0) {
    for (const family of pending) {
      if (betweenBlocks && steps === MAX_STEPS) return packed;
      if (steps++ % 32 === 0) yield* checkSpace;
      const cursor = cursors.get(family) ?? null;

      // The family saves the cursor in the same transaction that retires ordinary rows.
      const saveProgress = (value: string | null) => {
        if (value === null) cursors.delete(family);
        else cursors.set(family, value);
        return value === null
          ? sql`DELETE FROM history_packing_progress WHERE family = ${family}`.pipe(Effect.asVoid)
          : sql`
                INSERT INTO history_packing_progress (family, cursor) VALUES (${family}, ${value})
                ON CONFLICT (family) DO UPDATE SET cursor = excluded.cursor
              `.pipe(Effect.asVoid);
      };
      const result = yield* packers[family](
        sql,
        cutoff,
        cursor,
        saveProgress,
        betweenBlocks ? "background" : "offline",
      );
      if (result.done) {
        pending.delete(family);
      } else if (result.packedRows === 0 && (cursors.get(family) ?? null) === cursor) {
        return yield* new HistoryBlockError({ reason: "integrity" });
      }
      packed[family] += result.packedRows;
      yield* Effect.yieldNow;
      if (betweenBlocks) yield* betweenBlocks;
    }
  }
  return packed;
}, Effect.withTracerEnabled(false));

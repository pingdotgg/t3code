import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { withRecordIdTable } from "./orchestrationV2IdTable.ts";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TurnItem = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  runId: Schema.NullOr(Schema.String),
  nodeId: Schema.NullOr(Schema.String),
  providerThreadId: Schema.NullOr(Schema.String),
  providerTurnId: Schema.NullOr(Schema.String),
  nativeItemRef: Schema.NullOr(Schema.String),
  parentItemId: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  ordinal: Schema.Number,
  type: Schema.Literals(["reasoning", "assistant_message", "proposed_plan", "command_execution"]),
  status: Schema.Literals(["running", "completed", "failed"]),
  streaming: Schema.optionalKey(Schema.Boolean),
  updatedAt: Schema.DateTimeUtc,
  startedAt: Schema.DateTimeUtc,
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  legacyId: Schema.Number,
  relatedIds: Schema.Array(Schema.String),
});

const Snapshot = withRecordIdTable(
  Schema.Struct({
    projection: Schema.Struct({
      turnItems: Schema.Array(TurnItem),
      visibleTurnItems: Schema.Array(
        Schema.Struct({
          position: Schema.Number,
          sourceThreadId: Schema.String,
          sourceItemId: Schema.String,
          item: TurnItem,
        }),
      ),
    }),
    idTable: Schema.optionalKey(Schema.Literal(true)),
    compactItemFields: Schema.optionalKey(Schema.Literal(true)),
  }),
  () => "projection",
);

const encode = Schema.encodeSync(Schema.toCodecJson(Snapshot));
const decode = Schema.decodeUnknownSync(Schema.toCodecJson(Snapshot));

describe("withRecordIdTable + compactItemFields property round-trip", () => {
  it("round-trips 300 randomized turn-item snapshots losslessly across ID interning and delta field omission", () => {
    const rng = mulberry32(0x1d7ab1e);
    const threadIds = ["thread-a", "thread-b"] as const;
    const runIds = [null, "run-1", "run-2"] as const;
    const types = ["reasoning", "assistant_message", "proposed_plan", "command_execution"] as const;
    const statuses = ["running", "completed", "failed"] as const;

    for (let trial = 0; trial < 300; trial++) {
      const count = Math.floor(rng() * 8);
      let timeMs = 1_770_000_000_000;
      let ordinal = 0;
      const items: Array<typeof TurnItem.Type> = [];
      for (let i = 0; i < count; i++) {
        timeMs += rng() > 0.3 ? Math.floor(rng() * 5_000) : 0;
        ordinal += rng() > 0.25 ? 1 : 2;
        const updatedAt = DateTime.makeUnsafe(timeMs);
        const startedAt = rng() > 0.4 ? updatedAt : DateTime.makeUnsafe(timeMs - 100);
        const type = types[Math.floor(rng() * types.length)]!;
        const status = statuses[Math.floor(rng() * statuses.length)]!;
        items.push({
          id: `item-${trial}-${i}`,
          threadId: threadIds[Math.floor(rng() * threadIds.length)]!,
          runId: runIds[Math.floor(rng() * runIds.length)]!,
          nodeId: rng() > 0.5 ? "node-1" : null,
          providerThreadId: rng() > 0.5 ? "pt-1" : null,
          providerTurnId: rng() > 0.5 ? "pturn-1" : null,
          nativeItemRef: rng() > 0.7 ? `ref-${i}` : null,
          parentItemId: rng() > 0.7 ? `item-${trial}-0` : null,
          title: rng() > 0.6 ? `Title ${i}` : null,
          ordinal,
          type,
          status,
          ...(type !== "command_execution" ? { streaming: rng() > 0.7 } : {}),
          updatedAt,
          startedAt,
          completedAt: status === "completed" ? updatedAt : null,
          legacyId: Math.floor(rng() * 5),
          relatedIds: rng() > 0.5 ? [`item-${trial}-0`, threadIds[0]] : [],
        });
      }

      const payload = {
        projection: {
          turnItems: items,
          visibleTurnItems: items.map((item, idx) => ({
            position: idx,
            sourceThreadId: rng() > 0.2 ? item.threadId : threadIds[1],
            sourceItemId: rng() > 0.2 ? item.id : `item-${trial}-0`,
            item,
          })),
        },
      };

      const wireJson = JSON.parse(
        JSON.stringify(encode({ ...payload, idTable: true, compactItemFields: true })),
      );
      const decoded = decode(wireJson);
      expect(decoded).toEqual(payload);
    }
  });
});

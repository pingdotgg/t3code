import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { withRecordIdTable } from "./orchestrationV2IdTable.ts";

const Page = withRecordIdTable(
  Schema.Struct({
    rows: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        count: Schema.Number,
        parentIds: Schema.Array(Schema.String),
        mergedId: Schema.optional(Schema.String),
        item: Schema.Struct({
          ownerId: Schema.NullOr(Schema.String),
          legacyId: Schema.Number,
          id: Schema.optionalKey(Schema.String),
          nativeItemRef: Schema.optionalKey(Schema.Struct({ nativeId: Schema.String })),
        }),
      }),
    ),
    idTable: Schema.optionalKey(Schema.Literals([true, "nativeIdSuffixes"])),
  }),
  () => null,
);
const encode = Schema.encodeSync(Schema.toCodecJson(Page));
const decode = Schema.decodeUnknownSync(Schema.toCodecJson(Page));

describe("record ID table", () => {
  it("reuses an escaped native ID only on an exact match and only after opt-in", () => {
    const row = (id: string, nativeId: string) => ({
      id,
      count: 1,
      parentIds: [],
      item: { id, ownerId: null, legacyId: 3, nativeItemRef: { nativeId } },
    });
    const value = { rows: [row("item:call_42%3A0", "call_42:0"), row("item:other", "different")] };
    const plain = encode({ ...value, idTable: true });
    const compact = encode({ ...value, idTable: "nativeIdSuffixes" });
    expect(JSON.stringify(plain)).toContain('"nativeId":"call_42:0"');
    expect(compact).toMatchObject({
      rows: [
        { item: { nativeItemRef: { nativeId: true } } },
        { item: { nativeItemRef: { nativeId: "different" } } },
      ],
    });
    expect(decode(JSON.parse(JSON.stringify(compact)))).toEqual(value);
  });

  it("interns record ID slots and restores them exactly, numbers included", () => {
    const value = {
      rows: [
        { id: "row:a", count: 7, parentIds: ["row:b"], item: { ownerId: "row:b", legacyId: 3 } },
        { id: "row:b", count: 3, parentIds: [], item: { ownerId: null, legacyId: 0 } },
      ],
    };
    const wire = JSON.parse(JSON.stringify(encode({ ...value, idTable: true })));

    expect(wire).toEqual({
      rows: [
        { id: 0, count: 7, parentIds: [1], item: { ownerId: 1, legacyId: 2 } },
        { id: 1, count: 3, parentIds: [], item: { ownerId: null, legacyId: 3 } },
      ],
      ids: ["row:a", "row:b", 3, 0],
    });
    expect(decode(wire)).toEqual(value);
    // The table is consumed, so a second decode of the same object cannot remap numbers.
    expect(decode(wire)).toEqual(value);
  });

  it("sends and reads the plain form without the marker", () => {
    const value = {
      rows: [{ id: "row:a", count: 1, parentIds: [], item: { ownerId: null, legacyId: 1 } }],
    };

    expect(encode(value)).toEqual(value);
    expect(decode(value)).toEqual(value);
  });
});

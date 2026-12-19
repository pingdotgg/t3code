import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { packColumns, unpackColumns } from "./orchestrationV2Columns.ts";

const wireOf = (value: unknown): { value: unknown; columns?: unknown } =>
  JSON.parse(JSON.stringify(packColumns({ value })));

/** What a client holds after the trip, as JSON text: key order and missing keys both show. */
const received = (value: unknown): string => {
  const wire = wireOf(value);
  unpackColumns(wire);
  expect(wire.columns).toBeUndefined();
  return JSON.stringify(wire.value);
};

const sent = (value: unknown): string =>
  JSON.stringify(JSON.parse(JSON.stringify({ value })).value);

const instant = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

describe("column wire form", () => {
  it("sends rows as columns, integers and instants as deltas, and marks the payload", () => {
    const rows = [
      { id: 10, at: "2026-10-01T00:00:00.000Z", title: "a", done: null },
      { id: 11, at: "2026-10-01T00:00:01.500Z", title: "b", done: null },
      { id: 12, at: "2026-10-01T00:00:01.500Z", title: "c", done: true },
      { id: 20, at: "2026-09-30T23:59:59.999Z", title: "d", done: null },
    ];
    const mixed = [{ a: 1 }, { a: 2, b: "x" }, { a: 3 }, { b: "y", a: 4 }, { a: 5 }, { a: 6 }];

    expect(wireOf(rows)).toEqual({
      value: [
        "~c",
        ["id", "at", "title", "done"],
        ["~d", 10, 1, 1, 8],
        ["~t", Date.parse("2026-10-01T00:00:00.000Z"), 1500, 0, -1501],
        ["a", "b", "c", "d"],
        [null, null, true, null],
      ],
      columns: true,
    });
    expect(wireOf(mixed).value).toEqual([
      "~s",
      ["a", "b"],
      [[0], [0, 1], [1, 0]],
      [0, 1, 0, 2, 0, 0],
      ["~d", 1, 1, 1, 1, 1, 1],
      ["x", "y"],
    ]);
    expect(received(rows)).toBe(sent(rows));
    expect(received(mixed)).toBe(sent(mixed));
  });

  it.each<[string, unknown]>([
    [
      "missing, null and undefined members",
      [{ a: 1 }, { a: null }, { a: undefined }, {}, { a: 2 }],
    ],
    [
      "rows whose key order differs",
      [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
        { a: 1, b: 2 },
        { b: 3, a: 4 },
      ],
    ],
    ["integer-like keys", [{ b: 1, 2: "x", 1: "y" }, { 1: "p", b: 2, 2: "q" }, { 2: 0 }, { 1: 1 }]],
    [
      "a shape that changes partway",
      [{ a: 1 }, { a: 2 }, { a: 3 }, { b: 4 }, { b: 5 }, { c: 6, a: 7 }],
    ],
    ["rows that all differ", [{ a: 1 }, { b: 1 }, { c: 1 }, { d: 1 }]],
    ["empty rows", [{}, {}, {}, {}, { a: 1 }]],
    [
      "a mixed array",
      [1, "a", { a: [{ b: 1 }, { b: 2 }, { b: 3 }, { b: 4 }] }, [1, 2, 3, 4], null],
    ],
    ["nested arrays", [[{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }], [], [[]], [[1, 2, 3, 4, 5]]]],
    ["records inside records", [{ r: { x: 1 } }, { r: { x: 2 } }, { r: { y: 3 } }, { r: null }]],
    ["empty containers", { a: [], b: {}, c: [[], {}], d: [{}, {}, {}, {}] }],
    ["integers past the safe range", [2 ** 53, 2 ** 53 + 2, 1, 2]],
    ["integers whose difference is unsafe", [-(2 ** 53 - 1), 2 ** 53 - 1, 0, 1]],
    ["fractions, exponents and negative zero", [1.5, 1e300, -0, 5e-324, 2, 3]],
    ["numbers JSON turns into null", [1, Number.NaN, Number.POSITIVE_INFINITY, 4]],
    ["booleans and nulls", [true, false, null, true, null]],
    [
      "instants across 1970 and the year range",
      [instant(-1), instant(0), "0000-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"],
    ],
    [
      "a date that does not exist",
      ["2026-02-30T00:00:00.000Z", instant(0), instant(1), instant(2)],
    ],
    [
      "an hour that does not exist",
      [instant(0), "2026-01-01T24:00:00.000Z", instant(1), instant(2)],
    ],
    [
      "an instant with an offset",
      [instant(0), instant(1), "2026-01-01T00:00:00.000+00:00", instant(2)],
    ],
    [
      "an instant without milliseconds",
      [instant(0), instant(1), instant(2), "2026-01-01T00:00:00Z"],
    ],
    ["instants beside other strings", [instant(0), instant(1), instant(2), "soon"]],
    ["an array that looks like columns", ["~c", ["a"], [1], [2]]],
    ["an array that looks like mixed rows", ["~s", ["a"], [[0]], [0], [1]]],
    ["an array that looks like integer deltas", ["~d", 1, 2, 3]],
    ["an array that looks like instant deltas", ["~t", 0, 1, 2, { a: ["~d", 1] }]],
    [
      "leading tildes of any length",
      [["~"], ["~~"], ["~~c", "~c"], ["~/home", "~/work", "~", "~~"]],
    ],
    ["marker strings as column values", [{ a: "~c" }, { a: "~s" }, { a: "~d" }, { a: "~t" }]],
    [
      "marker strings as keys",
      [
        { "~c": 1, columns: true },
        { "~c": 2, columns: true },
        { "~c": 3, columns: 1 },
        { "~c": 4, columns: 2 },
      ],
    ],
    [
      "a nested member named columns",
      { columns: true, rows: [{ columns: true }, { columns: 1 }, { columns: 2 }, { columns: 3 }] },
    ],
    [
      "an own __proto__ key in every row",
      JSON.parse(
        '[{"__proto__":{"a":1},"b":1},{"__proto__":2,"b":2},{"__proto__":null,"b":3},{"__proto__":4,"b":4}]',
      ),
    ],
    [
      "an own __proto__ key in one row",
      JSON.parse('[{"b":1},{"__proto__":{"a":1},"b":2},{"b":3},{"b":4},{"b":5},{"b":6}]'),
    ],
    [
      "an own __proto__ key beside a reshaped member",
      JSON.parse('{"__proto__":[{"a":1},{"a":2},{"a":3},{"a":4}],"b":[1,2,3,4]}'),
    ],
  ])("gives back %s exactly", (_, value) => {
    const before = JSON.stringify(value);
    expect(received(value)).toBe(sent(value));
    expect(JSON.stringify(value)).toBe(before);
  });

  it("gives back generated values exactly", () => {
    // mulberry32: a fixed seed keeps every run on the same cases.
    let state = 0x5eed1e55;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (below: number) => Math.floor(random() * below);
    const pick = <T>(options: ReadonlyArray<T>): T => options[int(options.length)]!;
    const times = <T>(count: number, make: (index: number) => T) =>
      Array.from({ length: count }, (_, i) => make(i));
    const KEYS = [
      "id",
      "threadId",
      "at",
      "kind",
      "text",
      "item",
      "0",
      "10",
      "~c",
      "~s",
      "columns",
      "",
      "__proto__",
    ];
    const STRINGS = [
      "",
      "a",
      "~",
      "~c",
      "~s",
      "~d",
      "~t",
      "~~c",
      "~/src",
      "2026-02-30T00:00:00.000Z",
      "__proto__",
    ];
    const NUMBERS = [0, -0, 1, -1, 0.5, 1e21, 2 ** 53, -(2 ** 53), 2 ** 53 - 1, Number.NaN];
    const scalar = (): unknown => {
      const roll = int(10);
      if (roll < 3) return int(2000) - 1000;
      if (roll < 4) return pick(NUMBERS);
      if (roll < 6) return pick(STRINGS);
      if (roll < 7) return instant(int(4_000_000_000_000) - 1_000_000_000_000);
      if (roll < 8) return null;
      if (roll < 9) return random() < 0.5;
      return `text ${int(50)}`;
    };
    const run = (): Array<unknown> => {
      const length = int(9);
      const roll = int(5);
      let at = int(2_000_000_000_000);
      let n = int(100);
      if (roll === 0) return times(length, () => (n += int(7) - 2));
      if (roll === 1) return times(length, () => instant((at += int(90_000))));
      if (roll === 2) return times(length, scalar);
      return times(length, () => value(0));
    };
    const record = (keys: ReadonlyArray<string>, depth: number): unknown =>
      // `fromEntries` defines members, so a `__proto__` entry is an own key as `JSON.parse` makes it.
      Object.fromEntries(
        keys.flatMap((key) => {
          const roll = int(20);
          if (roll === 0) return [];
          if (roll === 1) return [[key, undefined]];
          return [[key, key === "at" ? instant(int(2_000_000_000_000)) : value(depth - 1)]];
        }),
      );
    const table = (depth: number): Array<unknown> => {
      const shapes = times(1 + int(3), () => times(int(5), () => pick(KEYS)));
      return times(int(12), () => {
        const keys = pick(shapes);
        return record(random() < 0.1 ? [...keys].reverse() : keys, depth);
      });
    };
    const value = (depth: number): unknown => {
      if (depth <= 0) return scalar();
      const roll = int(10);
      if (roll < 4) return table(depth);
      if (roll < 6) return run();
      if (roll < 8)
        return record(
          times(int(5), () => pick(KEYS)),
          depth,
        );
      if (roll < 9) return times(int(6), () => value(depth - 1));
      return scalar();
    };

    let reshaped = 0;
    for (let index = 0; index < 1500; index++) {
      const generated = value(1 + int(3));
      const before = JSON.stringify(generated);
      const plain = sent(generated);
      if (JSON.stringify(wireOf(generated).value) !== plain) reshaped++;
      if (received(generated) !== plain) expect.fail(`case ${index} changed: ${before}`);
      if (JSON.stringify(generated) !== before) expect.fail(`case ${index} mutated: ${before}`);
    }
    // Most cases must take a reshaped path, or the generator has stopped testing it.
    expect(reshaped).toBeGreaterThan(500);
  });

  it("reads a payload without the marker as it is, and a malformed one without throwing", () => {
    const fromOlderServer = { rows: ["~c", ["a"], [1, 2]], ids: ["~d", 1, 2] };
    unpackColumns(fromOlderServer);
    expect(fromOlderServer).toEqual({ rows: ["~c", ["a"], [1, 2]], ids: ["~d", 1, 2] });

    for (const rows of [
      ["~c"],
      ["~c", [], []],
      ["~s", ["a"], [], [3], [1]],
      ["~t", "x"],
      ["~c", ["__proto__"], [{ polluted: true }]],
    ]) {
      const malformed: { columns?: boolean; rows: unknown } = { columns: true, rows };
      expect(() => unpackColumns(malformed)).not.toThrow();
      expect(malformed.columns).toBeUndefined();
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    }
    for (const notAPayload of [null, 1, "columns", [{ columns: true }]]) {
      expect(() => unpackColumns(notAPayload)).not.toThrow();
    }
  });
});

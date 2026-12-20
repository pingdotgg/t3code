import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { collectUint8StreamText } from "./collectStreamText.ts";

const encoder = new TextEncoder();

describe("collectUint8StreamText", () => {
  it.effect("truncates by bytes and appends an optional marker once", () =>
    Effect.gen(function* () {
      const result = yield* collectUint8StreamText({
        stream: Stream.make(encoder.encode("abcdef"), encoder.encode("ghij")),
        maxBytes: 5,
        truncatedMarker: "[truncated]",
      });

      assert.deepStrictEqual(result, {
        text: "abcde[truncated]",
        bytes: 5,
        truncated: true,
        invalidUtf8: false,
      });
    }),
  );

  it.effect("reports invalid UTF-8 separately from a literal replacement character", () =>
    Effect.gen(function* () {
      const invalid = yield* collectUint8StreamText({
        stream: Stream.make(new Uint8Array([0x66, 0x80, 0x6f])),
      });
      const literal = yield* collectUint8StreamText({
        stream: Stream.make(encoder.encode("before\uFFFDafter")),
      });

      assert.strictEqual(invalid.invalidUtf8, true);
      assert.strictEqual(invalid.text, "f\uFFFDo");
      assert.strictEqual(literal.invalidUtf8, false);
      assert.strictEqual(literal.text, "before\uFFFDafter");
    }),
  );

  it.effect("ignores an empty chunk at the byte cap", () =>
    Effect.gen(function* () {
      const result = yield* collectUint8StreamText({
        stream: Stream.make(encoder.encode("abcde"), new Uint8Array(0)),
        maxBytes: 5,
        truncatedMarker: "[truncated]",
      });
      assert.deepStrictEqual(result, {
        text: "abcde",
        bytes: 5,
        truncated: false,
        invalidUtf8: false,
      });
    }),
  );

  it.effect("drops a character cut by the byte cap without flagging invalid UTF-8", () =>
    Effect.gen(function* () {
      const bytes = encoder.encode("a😀");
      const result = yield* collectUint8StreamText({
        stream: Stream.fromIterable(Array.from(bytes, (byte) => Uint8Array.of(byte))),
        maxBytes: 4,
        truncatedMarker: "[truncated]",
      });
      assert.deepStrictEqual(result, {
        text: "a[truncated]",
        bytes: 4,
        truncated: true,
        invalidUtf8: false,
      });
    }),
  );

  it.effect("still flags corrupt bytes before the byte cap", () =>
    Effect.gen(function* () {
      const result = yield* collectUint8StreamText({
        stream: Stream.make(Uint8Array.of(0x61, 0xe0, 0x80, 0x62)),
        maxBytes: 3,
        truncatedMarker: "[truncated]",
      });
      assert.strictEqual(result.truncated, true);
      assert.strictEqual(result.invalidUtf8, true);
    }),
  );
});

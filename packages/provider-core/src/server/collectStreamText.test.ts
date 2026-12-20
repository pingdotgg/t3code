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

  it.effect("ignores empty chunks at the byte cap without reporting truncation", () =>
    Effect.gen(function* () {
      const exactCap = yield* collectUint8StreamText({
        stream: Stream.make(encoder.encode("abcde"), new Uint8Array(0)),
        maxBytes: 5,
        truncatedMarker: "[truncated]",
      });
      assert.deepStrictEqual(exactCap, {
        text: "abcde",
        bytes: 5,
        truncated: false,
        invalidUtf8: false,
      });

      const zeroCap = yield* collectUint8StreamText({
        stream: Stream.make(new Uint8Array(0), new Uint8Array(0)),
        maxBytes: 0,
        truncatedMarker: "[truncated]",
      });
      assert.deepStrictEqual(zeroCap, {
        text: "",
        bytes: 0,
        truncated: false,
        invalidUtf8: false,
      });

      const overflowAfterEmpty = yield* collectUint8StreamText({
        stream: Stream.make(encoder.encode("abcde"), new Uint8Array(0), encoder.encode("f")),
        maxBytes: 5,
        truncatedMarker: "[truncated]",
      });
      assert.deepStrictEqual(overflowAfterEmpty, {
        text: "abcde[truncated]",
        bytes: 5,
        truncated: true,
        invalidUtf8: false,
      });
    }),
  );

  it.effect("trims valid incomplete trailing UTF-8 sequences only when truncated", () =>
    Effect.gen(function* () {
      const cases = [
        { input: "aé", maxBytes: 2, expectedText: "a[truncated]" },
        { input: "a漢", maxBytes: 3, expectedText: "a[truncated]" },
        { input: "a—", maxBytes: 2, expectedText: "a[truncated]" },
        { input: "a😀", maxBytes: 4, expectedText: "a[truncated]" },
        { input: "😀x", maxBytes: 2, expectedText: "[truncated]" },
      ] as const;

      for (const testCase of cases) {
        const bytes = encoder.encode(testCase.input);
        const singleChunk = yield* collectUint8StreamText({
          stream: Stream.make(bytes),
          maxBytes: testCase.maxBytes,
          truncatedMarker: "[truncated]",
        });
        assert.deepStrictEqual(singleChunk, {
          text: testCase.expectedText,
          bytes: testCase.maxBytes,
          truncated: true,
          invalidUtf8: false,
        });

        const splitChunks = yield* collectUint8StreamText({
          stream: Stream.fromIterable(Array.from(bytes, (byte) => Uint8Array.of(byte))),
          maxBytes: testCase.maxBytes,
          truncatedMarker: "[truncated]",
        });
        assert.deepStrictEqual(splitChunks, {
          text: testCase.expectedText,
          bytes: testCase.maxBytes,
          truncated: true,
          invalidUtf8: false,
        });
      }

      const boundary = yield* collectUint8StreamText({
        stream: Stream.make(encoder.encode("éx")),
        maxBytes: 2,
        truncatedMarker: "[truncated]",
      });
      assert.deepStrictEqual(boundary, {
        text: "é[truncated]",
        bytes: 2,
        truncated: true,
        invalidUtf8: false,
      });

      const nonTruncatedIncomplete = yield* collectUint8StreamText({
        stream: Stream.make(Uint8Array.of(0x61, 0xc3)),
        maxBytes: 5,
      });
      assert.deepStrictEqual(nonTruncatedIncomplete, {
        text: "a\uFFFD",
        bytes: 2,
        truncated: false,
        invalidUtf8: true,
      });
    }),
  );

  it.effect("keeps invalidUtf8 true for corrupt trailing bytes on truncated streams", () =>
    Effect.gen(function* () {
      const invalidSamples = [
        Uint8Array.of(0x61, 0xff, 0x62),
        Uint8Array.of(0x61, 0xc0, 0x62),
        Uint8Array.of(0x61, 0xc1, 0x62),
        Uint8Array.of(0x61, 0xe0, 0x80, 0x62),
        Uint8Array.of(0x61, 0xed, 0xa0, 0x62),
        Uint8Array.of(0x61, 0xf0, 0x80, 0x62),
        Uint8Array.of(0x61, 0xf4, 0x90, 0x62),
        Uint8Array.of(0x61, 0x80, 0x62),
        Uint8Array.of(0x80, 0x62),
      ];

      for (const sample of invalidSamples) {
        const result = yield* collectUint8StreamText({
          stream: Stream.make(sample),
          maxBytes: sample.byteLength - 1,
          truncatedMarker: "[truncated]",
        });
        assert.strictEqual(result.truncated, true);
        assert.strictEqual(result.bytes, sample.byteLength - 1);
        assert.strictEqual(result.invalidUtf8, true);
      }
    }),
  );
});

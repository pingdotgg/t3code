import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import { downloadText } from "./fullFileText";
import { RENDERED_MAX_LINES } from "./largeTextProtocol";

const encoder = new TextEncoder();

const downloadChunks = (chunks: ReadonlyArray<Uint8Array>) =>
  downloadText("http://localhost/assets/file.ts").pipe(
    Stream.runLast,
    Effect.map(Option.getOrThrow),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(chunk.slice());
              }
              controller.close();
            },
          }),
        ),
      ),
    ),
  );

const download = (file: Uint8Array) => downloadChunks([file]);

describe("downloadText", () => {
  it.effect(
    "drops a leading byte order mark as the preview read does, and keeps a later U+FEFF",
    () =>
      Effect.gen(function* () {
        const whole = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode("one\n﻿two\n")]);
        expect((yield* download(whole)).text).toBe("one\n﻿two\n");
      }),
  );

  it.effect(
    "reads a file as GB18030 once a later chunk is not UTF-8, as the preview read does",
    () =>
      Effect.gen(function* () {
        const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
        const utf8 = encoder.encode("中文");
        const cases = [
          { chunks: [encoder.encode("ascii\n"), gbk], text: "ascii\n中文" },
          {
            chunks: [encoder.encode("ascii\n"), gbk.subarray(0, 1), gbk.subarray(1)],
            text: "ascii\n中文",
          },
          {
            chunks: [new Uint8Array([...encoder.encode("ab"), 0xd6]), gbk.subarray(1)],
            text: "ab中文",
          },
          { chunks: [gbk], text: "中文" },
          { chunks: [encoder.encode("ascii\n"), gbk.subarray(0, 1)], text: "ascii\n\ufffd" },
          { chunks: [utf8.subarray(0, 2), utf8.subarray(2)], text: "中文" },
        ];
        for (const { chunks, text } of cases) {
          expect((yield* downloadChunks(chunks)).text).toBe(text);
        }
      }),
  );

  it.effect("stops at the first text past the lines the main thread can lay out", () =>
    Effect.gen(function* () {
      const file = yield* download(encoder.encode("\n".repeat(RENDERED_MAX_LINES + 10)));
      expect(file.lines).toBeGreaterThan(RENDERED_MAX_LINES);
    }),
  );

  it.effect("enforces the line limit for carriage-return line endings", () =>
    Effect.gen(function* () {
      const cr = yield* download(encoder.encode("x\r".repeat(RENDERED_MAX_LINES + 1)));
      const lf = yield* download(encoder.encode("x\n".repeat(RENDERED_MAX_LINES + 1)));
      expect(cr.lines).toBeGreaterThan(RENDERED_MAX_LINES);
      expect(cr.lines).toBe(lf.lines);
    }),
  );

  it.effect("counts a CRLF split across streamed chunks as a single line break", () =>
    Effect.gen(function* () {
      const file = yield* downloadChunks([
        encoder.encode("one\r"),
        encoder.encode("\ntwo\r"),
        encoder.encode(""),
        encoder.encode("\nthree\r"),
        encoder.encode("\rfour"),
      ]);
      expect(file.text).toBe("one\r\ntwo\r\nthree\r\rfour");
      expect(file.lines).toBe(5);
    }),
  );
});

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";

import { downloadText, estimatedLines, shouldHighlightFile } from "./fullFileText";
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
  it.effect("stops highlighting when dense lines follow a sparse 1 MiB preview", () =>
    Effect.gen(function* () {
      const preview = "x".repeat(1024 * 1024);
      const bytes = encoder.encode(preview + "\nshort".repeat(200_000));
      const estimate = estimatedLines(preview, bytes.length);
      const file = yield* download(bytes);
      expect(shouldHighlightFile(estimate, 1)).toBe(true);
      expect(shouldHighlightFile(estimate, file.lines)).toBe(false);
    }),
  );

  it.effect("stops at the first text past the lines the main thread can lay out", () =>
    Effect.gen(function* () {
      const file = yield* download(encoder.encode("\n".repeat(RENDERED_MAX_LINES + 10)));
      expect(file.lines).toBeGreaterThan(RENDERED_MAX_LINES);
    }),
  );

  it.effect("reads GBK split across chunks whole, and other text that is not UTF-8 as before", () =>
    Effect.gen(function* () {
      const read = (...chunks: Array<ArrayLike<number>>) =>
        downloadChunks(chunks.map((chunk) => Uint8Array.from(chunk)));
      expect((yield* read([0x41, 0xd6], [0xd0, 0xce, 0xc4, 0x0a])).text).toBe("A中文\n");
      expect((yield* read([0x63, 0x61, 0x66, 0xe9, 0x20, 0x78])).text).toBe("caf\uFFFD x");
    }),
  );

  it.effect("keeps the signed asset URL out of spans", () =>
    Effect.gen(function* () {
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span: (options) => {
          spans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      yield* download(encoder.encode("text\n")).pipe(Effect.withTracer(tracer));
      expect(spans).toEqual([]);
    }),
  );

  it.effect("counts a CRLF split across chunks once", () =>
    Effect.gen(function* () {
      const split = yield* downloadChunks([encoder.encode("a\r"), encoder.encode("\nb\nc")]);
      expect(split.lines).toBe(3);
      expect((yield* download(encoder.encode("a\r\nb\rc\n"))).lines).toBe(4);
    }),
  );
});

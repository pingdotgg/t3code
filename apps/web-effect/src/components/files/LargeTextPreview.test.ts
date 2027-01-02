import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { DownloadText, downloadedText, highlightLimit } from "./LargeTextPreview.ts";

it.effect("keeps the signed asset URL out of spans", () =>
  Effect.gen(function* () {
    const spans: Array<string> = [];
    const tracer = Tracer.make({
      span: (options) => {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    yield* Stream.runDrain(
      DownloadText.make({ url: "http://localhost/assets/token/file.ts" }).stream,
    ).pipe(
      Effect.provide(DownloadText.layer),
      Effect.provideService(FetchHttpClient.Fetch, () => Promise.resolve(new Response("text\n"))),
      Effect.withTracer(tracer),
    );
    expect(spans).toEqual([]);
  }),
);

it("highlights every line of a file estimated within Pierre's limit, and none past it, as apps/web", () => {
  const preview = "a: 1\n".repeat(1_000);
  // 1,000 lines in 5,000 bytes: about 30,000 lines in 150 kB, 200,000 lines in 1 MB.
  expect(highlightLimit(preview, 150_000)).toBe(Number.POSITIVE_INFINITY);
  expect(highlightLimit(preview, 1_000_000)).toBe(0);
});

it.effect(
  "reads a GBK file split across chunks whole, and other text that is not UTF-8 as before, as apps/web",
  () =>
    Effect.gen(function* () {
      const read = (...chunks: Array<ArrayLike<number>>) =>
        Stream.runLast(
          downloadedText(Stream.fromIterable(chunks.map((c) => Uint8Array.from(c)))),
        ).pipe(Effect.map((last) => (last._tag === "Some" ? last.value.text : "")));
      expect(yield* read([0x41, 0xd6], [0xd0, 0xce, 0xc4, 0x0a])).toBe("A中文\n");
      expect(yield* read([0x63, 0x61, 0x66, 0xe9, 0x20, 0x78])).toBe("caf\uFFFD x");
    }),
);

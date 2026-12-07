import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";

import { DownloadText, highlightLimit } from "./LargeTextPreview.ts";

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

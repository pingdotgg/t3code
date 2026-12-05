import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";

import { DownloadText } from "./LargeTextPreview.ts";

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

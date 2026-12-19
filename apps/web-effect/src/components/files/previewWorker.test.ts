import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { readPreviewBytes } from "./previewWorker.ts";

it.effect("a rejected preview download is cancelled, as apps/web", () =>
  Effect.gen(function* () {
    const signals: Array<AbortSignal> = [];
    const client = HttpClient.make((request, _url, signal) => {
      signals.push(signal);
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("missing", { status: 404 })),
      );
    });
    const result = yield* readPreviewBytes("https://files.test/a.docx", 1024).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.flip,
    );
    assert.strictEqual(result.code, "document-unavailable");
    assert.isTrue(signals[0]?.aborted);
  }),
);

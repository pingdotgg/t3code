import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { readPreviewText } from "./previewText.ts";
import { readPreviewBytes } from "./previewWorker.ts";

const answering = (statuses: Array<number>) => {
  const asked: Array<number> = [];
  const layer = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, () => {
        const status = statuses[asked.length] ?? 200;
        asked.push(status);
        return Promise.resolve(new Response(status === 200 ? "bytes" : null, { status }));
      }),
    ),
  );
  return { asked, layer };
};

it.effect(
  "a preview download cut by a dropped connection loads on its second try, as apps/web (#63166)",
  () =>
    Effect.gen(function* () {
      const tunnel = answering([502]);
      const fiber = yield* readPreviewBytes("https://host/file.pdf", 100).pipe(
        Effect.provide(tunnel.layer),
        Effect.forkChild,
      );
      yield* TestClock.adjust("2 seconds");
      const bytes = yield* Fiber.join(fiber);
      expect(new TextDecoder().decode(bytes)).toBe("bytes");
      expect(tunnel.asked).toEqual([502, 200]);

      // The host refusing the file is final.
      const refused = answering([404]);
      const error = yield* readPreviewBytes("https://host/gone.pdf", 100).pipe(
        Effect.provide(refused.layer),
        Effect.flip,
      );
      expect(error.code).toBe("document-unavailable");
      expect(refused.asked).toEqual([404]);

      // An attachment's text too.
      const text = answering([503]);
      const read = yield* readPreviewText("https://host/notes.txt", 5).pipe(
        Effect.provide(text.layer),
        Effect.forkChild,
      );
      yield* TestClock.adjust("2 seconds");
      expect((yield* Fiber.join(read)).text).toBe("bytes");
      expect(text.asked).toEqual([503, 200]);
    }),
);

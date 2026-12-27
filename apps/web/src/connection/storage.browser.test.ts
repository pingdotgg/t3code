import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { htmlRenderCache } from "../assets/htmlRenderCache";
import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("persists html_render documents per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const first = EnvironmentId.make("html-first");
      const second = EnvironmentId.make("html-second");
      const validHtml =
        '<!doctype html><html><head><style id="t3-theme"></style></head><body>ok</body></html>';
      const server = new Map([
        ["https://first.test/render.html", validHtml],
        ["https://second.test/render.html", validHtml],
      ]);
      yield* Effect.promise(async () => {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (input: string | URL | Request) => {
          const html = server.get(String(input));
          return html === undefined
            ? new Response("missing", { status: 404 })
            : new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
        }) as typeof fetch;
        try {
          expect(
            await htmlRenderCache.cacheFromUrl(
              { environmentId: first, attachmentId: "att-1" },
              "https://first.test/render.html",
            ),
          ).toBe(validHtml);
          expect(
            await htmlRenderCache.cacheFromUrl(
              { environmentId: second, attachmentId: "att-2" },
              "https://second.test/render.html",
            ),
          ).toBe(validHtml);
          await htmlRenderCache.flush();
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      expect(
        yield* Effect.promise(() =>
          htmlRenderCache.get({ environmentId: first, attachmentId: "att-1" }),
        ),
      ).toBe(validHtml);
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(
        yield* Effect.promise(() =>
          htmlRenderCache.get({ environmentId: first, attachmentId: "att-1" }),
        ),
      ).toBeNull();
      expect(
        yield* Effect.promise(() =>
          htmlRenderCache.get({ environmentId: second, attachmentId: "att-2" }),
        ),
      ).toBe(validHtml);
      yield* (yield* Persistence.EnvironmentCacheStore).clear(second);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("a background save replaces a copy from before the server's backup was restored", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-restored-backup");
      const projection = makeThreadProjectionFixture();
      yield* cache.saveThread(environmentId, {
        snapshotSequence: 500,
        eventLogId: "log-before-restore",
        projection,
      });
      const restored = { snapshotSequence: 100, eventLogId: "log-restored", projection };
      yield* cache.saveThreadIfNewer(environmentId, restored, () => true);
      const saved = yield* cache.loadThread(environmentId, projection.thread.id);
      expect(Option.map(saved, (snapshot) => snapshot.snapshotSequence)).toEqual(Option.some(100));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as SharedCache from "./SharedCache.ts";

describe("SharedCache", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.effect.each([
    { name: "never answers", respond: () => new Promise<never>(() => {}) },
    { name: "fails", respond: () => Promise.reject(new Error("cache unavailable")) },
  ])("reads as a miss and drops the write when Cloudflare's cache $name", ({ respond }) =>
    Effect.gen(function* () {
      vi.stubGlobal("caches", { open: () => Promise.resolve({ match: respond, put: respond }) });
      const cache = yield* SharedCache.SharedCache;
      const read = yield* Effect.forkChild(cache.get("key"));
      const write = yield* Effect.forkChild(cache.put("key", "value", 60));
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(read)).toBeUndefined();
      yield* Fiber.join(write);
    }).pipe(Effect.provide(SharedCache.layerCloudflare("https://relay.example.test"))),
  );
});

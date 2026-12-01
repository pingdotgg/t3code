import { describe, expect, it } from "@effect/vitest";
import { computeDpopJwkThumbprint } from "@t3tools/shared/dpop";
import * as Effect from "effect/Effect";

import { layer, loadOrCreateProofKey } from "./dpop";

const deleteKeyDatabase = Effect.callback<void>((resume) => {
  const request = indexedDB.deleteDatabase("t3code:cloud-auth");
  request.addEventListener("success", () => resume(Effect.void));
  request.addEventListener("error", () => resume(Effect.die(request.error)));
});

const loadThumbprint = loadOrCreateProofKey().pipe(
  Effect.map((key) => computeDpopJwkThumbprint(key.publicJwk)),
);

describe("loadOrCreateProofKey", () => {
  it.effect("gives tabs that create the key at the same moment one shared key", () =>
    Effect.gen(function* () {
      yield* deleteKeyDatabase;

      const [first, second] = yield* Effect.all([loadThumbprint, loadThumbprint], {
        concurrency: "unbounded",
      });

      expect(second).toBe(first);
      expect(yield* loadThumbprint).toBe(first);
    }).pipe(Effect.provide(layer)),
  );
});

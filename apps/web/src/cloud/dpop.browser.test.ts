import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { randomUUID } from "../lib/utils";
import { layer, loadOrCreateProofKey } from "./dpop";

it.effect("keeps the same pairing key when independent clients initialize an empty store", () =>
  Effect.gen(function* () {
    const databaseName = "test-dpop-" + randomUUID();
    const open = indexedDB.open.bind(indexedDB);
    using _open = vi
      .spyOn(indexedDB, "open")
      .mockImplementation((name, version) =>
        open(name === "t3code:cloud-auth" ? databaseName : name, version),
      );
    const clients = yield* Effect.all([loadOrCreateProofKey(), loadOrCreateProofKey()], {
      concurrency: "unbounded",
    });
    const afterReload = yield* loadOrCreateProofKey();

    for (const client of clients) {
      expect(client.publicJwk).toEqual(afterReload.publicJwk);
    }
  }).pipe(Effect.provide(layer)),
);

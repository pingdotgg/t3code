import { Persistence } from "@t3tools/client-runtime/platform";
import type { DesktopBridge } from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ConnectionStorage from "../connection/storage";
import { makeThreadProjectionFixture } from "../test-fixtures";
import * as Dpop from "./dpop";

const deleteDatabase = (name: string) =>
  Effect.callback<void>((resume) => {
    const request = indexedDB.deleteDatabase(name);
    request.addEventListener("success", () => resume(Effect.void));
    request.addEventListener("error", () => resume(Effect.die(request.error)));
  });

/** What Chromium does when it finds the origin's IndexedDB corrupt. */
const deleteIndexedDb = Effect.all([
  deleteDatabase("t3code:cloud-auth"),
  deleteDatabase("t3code:connection-runtime"),
]);

let launches = 0;
/** A key load with no module state, as after a restart. */
const loadKeyAfterRestart = Effect.promise(
  () => import(/* @vite-ignore */ `./dpop.ts?launch=${++launches}`) as Promise<typeof Dpop>,
).pipe(Effect.flatMap((restarted) => restarted.loadOrCreateProofKey()));

const environmentId = EnvironmentId.make("dpop-key-loss");

describe("DPoP proof key", () => {
  it.effect(
    "a catalog saved after IndexedDB was deleted restarts with the key it is bound to",
    () =>
      Effect.gen(function* () {
        yield* deleteIndexedDb;
        const registrations = yield* Persistence.ConnectionRegistrationStore;
        const key = yield* Dpop.loadOrCreateProofKey();
        yield* registrations.setPinned(environmentId, true);

        yield* deleteIndexedDb;
        yield* registrations.setPinned(environmentId, false);

        expect((yield* loadKeyAfterRestart).publicJwk).toEqual(key.publicJwk);
      }).pipe(Effect.provide([ConnectionStorage.layer, Dpop.layer])),
  );

  it.effect(
    "the desktop app, whose catalog is a file, gets the key back with any cache write",
    () =>
      Effect.gen(function* () {
        yield* deleteIndexedDb;
        const cache = yield* Persistence.EnvironmentCacheStore;
        const snapshot = { snapshotSequence: 1, projection: makeThreadProjectionFixture() };
        const key = yield* Dpop.loadOrCreateProofKey();
        yield* cache.saveThread(environmentId, snapshot);

        yield* deleteIndexedDb;
        yield* cache.saveThread(environmentId, { ...snapshot, snapshotSequence: 2 });

        expect((yield* loadKeyAfterRestart).publicJwk).toEqual(key.publicJwk);
      }).pipe(Effect.provide([ConnectionStorage.layer, Dpop.layer])),
  );

  it.effect("the desktop app asks its main process for the key only when IndexedDB has none", () =>
    Effect.gen(function* () {
      yield* deleteIndexedDb;
      const pair = yield* Effect.promise(() =>
        crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]),
      );
      const { kty, crv, x, y, d } = yield* Effect.promise(() =>
        crypto.subtle.exportKey("jwk", pair.privateKey),
      );
      const loadOrCreateDpopKey = vi.fn<NonNullable<DesktopBridge["loadOrCreateDpopKey"]>>(() =>
        Promise.resolve({ kty: "EC", crv: "P-256", x: x!, y: y!, d: d! }),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          window.desktopBridge = { loadOrCreateDpopKey } as Partial<DesktopBridge> as DesktopBridge;
        }),
        () => Effect.sync(() => delete window.desktopBridge),
      );

      expect((yield* loadKeyAfterRestart).publicJwk).toEqual({ kty, crv, x, y });
      expect((yield* loadKeyAfterRestart).publicJwk).toEqual({ kty, crv, x, y });
      expect(loadOrCreateDpopKey).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(Dpop.layer)),
  );
});

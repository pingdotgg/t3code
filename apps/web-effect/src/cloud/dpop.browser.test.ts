import { computeDpopJwkThumbprint, DpopPublicJwk } from "@t3tools/shared/dpop";
import { assert, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { dpopKeyFromAppsWeb, loadOrCreateProofKey } from "./dpop.ts";

const OWN_DATABASE = "t3code:web-effect:cloud-auth";
const APPS_WEB_DATABASE = "t3code:cloud-auth";
const decodePublicJwk = Schema.decodeUnknownSync(DpopPublicJwk);

const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

const deleteDatabase = (name: string) =>
  promise(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      }),
  );

/** A proof key as apps/web's cloud/dpop.ts generates it. */
const appsWebKey = promise(async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = decodePublicJwk(await crypto.subtle.exportKey("jwk", pair.publicKey));
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  return { privateKey, publicJwk, thumbprint: computeDpopJwkThumbprint(publicJwk) };
});

const putAppsWebKey = (key: unknown) =>
  promise(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(APPS_WEB_DATABASE, 1);
        open.onupgradeneeded = () => open.result.createObjectStore("keys");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const transaction = open.result.transaction("keys", "readwrite");
          transaction.objectStore("keys").put(key, "relay-dpop-proof-key");
          transaction.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      }),
  );

const fresh = Effect.acquireRelease(
  Effect.all([deleteDatabase(OWN_DATABASE), deleteDatabase(APPS_WEB_DATABASE)]),
  () => Effect.all([deleteDatabase(OWN_DATABASE), deleteDatabase(APPS_WEB_DATABASE)]),
);

const load = loadOrCreateProofKey().pipe(
  Effect.provide(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
);

it.live("apps/web's key is adopted only when it has the shape apps/web stores", () =>
  Effect.gen(function* () {
    const key = yield* appsWebKey;
    const adopted = dpopKeyFromAppsWeb(key);
    assert.strictEqual(adopted?.privateKey, key.privateKey);
    assert.deepStrictEqual(adopted?.publicJwk, key.publicJwk);
    assert.strictEqual(adopted?.thumbprint, key.thumbprint);
    assert.isNull(dpopKeyFromAppsWeb(undefined));
    assert.isNull(dpopKeyFromAppsWeb({ ...key, privateKey: "not a key" }));
    assert.isNull(dpopKeyFromAppsWeb({ privateKey: key.privateKey, thumbprint: key.thumbprint }));
  }),
);

it.live(
  "the relay proof key apps/web made carries over, so its relay tokens stay valid after the switch",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* fresh;
        const key = yield* appsWebKey;
        yield* putAppsWebKey(key);

        const adopted = yield* load;
        assert.deepStrictEqual(adopted.publicJwk, key.publicJwk);
        // Kept in this app's own database, so it stays even if apps/web's is cleared.
        yield* deleteDatabase(APPS_WEB_DATABASE);
        assert.deepStrictEqual((yield* load).publicJwk, key.publicJwk);
      }),
    ),
);

it.live("without apps/web's key, a new one is made and apps/web's database is not created", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* fresh;
      const first = yield* load;
      assert.deepStrictEqual((yield* load).publicJwk, first.publicJwk);
      const names = (yield* promise(() => indexedDB.databases())).map(({ name }) => name);
      assert.notInclude(names, APPS_WEB_DATABASE);
    }),
  ),
);

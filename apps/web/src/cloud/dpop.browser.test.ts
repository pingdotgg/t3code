import { expect, it } from "@effect/vitest";
import { computeDpopJwkThumbprint } from "@t3tools/shared/dpop";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { layer, loadOrCreateProofKey } from "./dpop";

const DATABASE_NAME = "t3code:cloud-auth";

class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  cause: Schema.Defect(),
}) {}

const request = <A>(make: () => IDBRequest<A>) =>
  Effect.callback<A, StorageError>((resume) => {
    const pending = make();
    pending.addEventListener("success", () => resume(Effect.succeed(pending.result)));
    pending.addEventListener("error", () =>
      resume(Effect.fail(new StorageError({ cause: pending.error }))),
    );
  });

const wipeStorage = request(() => indexedDB.deleteDatabase(DATABASE_NAME));
const withCleanStorage = Effect.acquireRelease(wipeStorage, () => wipeStorage.pipe(Effect.orDie));

const storedKeyCount = Effect.scoped(
  Effect.gen(function* () {
    const database = yield* Effect.acquireRelease(
      request(() => {
        const open = indexedDB.open(DATABASE_NAME);
        // Reading must not create the database this waits for.
        open.addEventListener("upgradeneeded", () => open.transaction?.abort());
        return open;
      }),
      (opened) => Effect.sync(() => opened.close()),
    );
    return yield* request(() => database.transaction("keys").objectStore("keys").count());
  }),
);

const thumbprint = loadOrCreateProofKey().pipe(
  Effect.map((key) => computeDpopJwkThumbprint(key.publicJwk)),
);

const desktopJwk = {
  kty: "EC",
  crv: "P-256",
  x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
  y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
} as const;

/** The desktop app's bridge, over a key that outlives this origin's storage. */
const stubDesktop = Effect.acquireRelease(
  Effect.sync(() => {
    let created = false;
    vi.stubGlobal("desktopBridge", {
      getDpopPublicKey: async (create: boolean) => {
        created ||= create;
        return created ? desktopJwk : null;
      },
      signWithDpopKey: async () => new Uint8Array(64),
    });
  }),
  () => Effect.sync(() => vi.unstubAllGlobals()),
);

it.live("puts the key back when the browser deletes its storage while the app runs", () =>
  Effect.gen(function* () {
    yield* withCleanStorage;
    const running = yield* loadOrCreateProofKey();
    // The key is still stored for this signature; the check after it must not be remembered.
    yield* running.sign(new Uint8Array(4));
    yield* wipeStorage;
    yield* running.sign(new Uint8Array(4));
    yield* storedKeyCount.pipe(
      Effect.filterOrFail(
        (count) => count === 1,
        (count) => new StorageError({ cause: count }),
      ),
      Effect.eventually,
    );
    expect(yield* thumbprint).toBe(computeDpopJwkThumbprint(running.publicJwk));
  }).pipe(Effect.provide(layer)),
);

it.live("uses the desktop app's key, which outlives this origin's storage", () =>
  Effect.gen(function* () {
    yield* withCleanStorage;
    yield* stubDesktop;
    const desktopThumbprint = computeDpopJwkThumbprint(desktopJwk);
    expect(yield* thumbprint).toBe(desktopThumbprint);
    yield* wipeStorage;
    expect(yield* thumbprint).toBe(desktopThumbprint);
  }).pipe(Effect.provide(layer)),
);

it.live("keeps the key an existing desktop install is already signed in with", () =>
  Effect.gen(function* () {
    yield* withCleanStorage;
    const existing = yield* thumbprint;
    yield* stubDesktop;
    expect(yield* thumbprint).toBe(existing);
  }).pipe(Effect.provide(layer)),
);

it.live("agrees on one key when several tabs create it at once", () =>
  Effect.gen(function* () {
    yield* withCleanStorage;
    const thumbprints = yield* Effect.all(
      Array.from({ length: 8 }, () => thumbprint),
      { concurrency: "unbounded" },
    );
    expect(new Set([...thumbprints, yield* thumbprint]).size).toBe(1);
  }).pipe(Effect.provide(layer)),
);

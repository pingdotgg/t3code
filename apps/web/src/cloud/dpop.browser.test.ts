import { expect, it } from "@effect/vitest";
import type { DpopProof } from "@t3tools/client-runtime/relay";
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

/** Signs, then waits for the write-back that each signature starts in the background. */
const signAndWriteBack = (key: DpopProof.DpopProofKey) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const written = Promise.withResolvers<void>();
      const open = IDBDatabase.prototype.transaction;
      const spy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
        this: IDBDatabase,
        ...args
      ) {
        const transaction = open.apply(this, args);
        if (transaction.mode === "readwrite") {
          transaction.addEventListener("complete", () => written.resolve());
        }
        return transaction;
      });
      return { spy, written: written.promise };
    }),
    ({ written }) =>
      key.sign(new Uint8Array(4)).pipe(Effect.andThen(Effect.promise(() => written))),
    ({ spy }) => Effect.sync(() => spy.mockRestore()),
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
    yield* signAndWriteBack(running);
    yield* wipeStorage;
    yield* signAndWriteBack(running);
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

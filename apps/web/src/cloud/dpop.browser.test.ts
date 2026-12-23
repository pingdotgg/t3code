import { expect, it } from "@effect/vitest";
import { computeDpopJwkThumbprint } from "@t3tools/shared/dpop";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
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

/** Holds the write that puts the key back open until `release`, and records when it commits. */
const holdWriteBack = (events: string[]) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const started = Promise.withResolvers<void>();
      let released = false;
      const open = IDBDatabase.prototype.transaction;
      const spy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
        this: IDBDatabase,
        ...args
      ) {
        const transaction = open.apply(this, args);
        if (transaction.mode !== "readwrite") return transaction;
        const store = transaction.objectStore("keys");
        // A transaction stays open while it has requests.
        const hold = () => {
          if (!released) store.count().addEventListener("success", hold);
        };
        hold();
        transaction.addEventListener("complete", () => events.push("key stored"));
        started.resolve();
        return transaction;
      });
      return {
        spy,
        started: Effect.promise(() => started.promise),
        release: Effect.sync(() => {
          released = true;
        }),
      };
    }),
    ({ spy, release }) => release.pipe(Effect.andThen(Effect.sync(() => spy.mockRestore()))),
  );

/** The key one page load uses; the page is closed again afterwards. */
const thumbprint = loadOrCreateProofKey().pipe(
  Effect.map((key) => computeDpopJwkThumbprint(key.publicJwk)),
  Effect.scoped,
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

it.live("does not finish a signature before a key the browser deleted is stored again", () =>
  Effect.gen(function* () {
    yield* withCleanStorage;
    const events: string[] = [];
    const running = yield* Effect.gen(function* () {
      const key = yield* loadOrCreateProofKey();
      const writeBack = yield* holdWriteBack(events);
      yield* wipeStorage;
      const signing = yield* key
        .sign(new Uint8Array(4))
        .pipe(Effect.andThen(Effect.sync(() => events.push("signed"))), Effect.forkChild);
      yield* writeBack.started;
      // Signing alone takes one crypto call, so a second one started later outlasts it.
      yield* Effect.promise(() => crypto.subtle.generateKey("Ed25519", false, ["sign"]));
      yield* Effect.promise(() => indexedDB.databases());
      yield* writeBack.release;
      yield* Fiber.join(signing);
      return key;
    }).pipe(Effect.scoped);
    expect(events).toEqual(["key stored", "signed"]);
    expect(yield* thumbprint).toBe(computeDpopJwkThumbprint(running.publicJwk));
  }).pipe(Effect.provide(layer)),
);

it.effect("stores a deleted key again once the disk has space, without another signature", () =>
  Effect.gen(function* () {
    yield* withCleanStorage;
    const running = yield* Effect.gen(function* () {
      const key = yield* loadOrCreateProofKey();
      const writes = yield* Queue.unbounded<"refused" | "stored">();
      let full = true;
      const open = IDBDatabase.prototype.transaction;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
            this: IDBDatabase,
            ...args
          ) {
            const transaction = open.apply(this, args);
            if (transaction.mode !== "readwrite") return transaction;
            transaction.addEventListener("abort", () => Queue.offerUnsafe(writes, "refused"));
            transaction.addEventListener("complete", () => Queue.offerUnsafe(writes, "stored"));
            if (full) queueMicrotask(() => transaction.abort());
            return transaction;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      // The next attempt, after the pause the one before it left.
      const nextWrite = Effect.gen(function* () {
        yield* Effect.promise(() => indexedDB.databases());
        yield* TestClock.adjust("5 seconds");
        return yield* Queue.take(writes);
      });
      yield* wipeStorage;
      expect(yield* Queue.take(writes)).toBe("refused");
      const signing = yield* key.sign(new Uint8Array(4)).pipe(Effect.forkChild);
      for (let retry = 0; retry < 3; retry += 1) expect(yield* nextWrite).toBe("refused");
      // The last signature is made while the disk is still full, and does not fail.
      yield* Fiber.join(signing);
      full = false;
      expect(yield* nextWrite).toBe("stored");
      return key;
    }).pipe(Effect.scoped);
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

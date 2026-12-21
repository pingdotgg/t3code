import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestClock from "effect/testing/TestClock";
import { beforeEach, vi } from "vite-plus/test";

const { safeStorage } = vi.hoisted(() => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn<() => Promise<boolean>>(),
    isEncryptionAvailable: vi.fn<() => boolean>(),
    encryptString: vi.fn<(value: string) => Buffer>(),
    decryptString: vi.fn<(value: Buffer) => string>(),
    encryptStringAsync: vi.fn<(value: string) => Promise<Buffer>>(),
    decryptStringAsync:
      vi.fn<(value: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>>(),
  },
}));
vi.mock("electron", () => ({ safeStorage }));

import * as ElectronSafeStorage from "./ElectronSafeStorage.ts";

beforeEach(() => {
  ElectronSafeStorage.resetEncryptionAvailabilityCacheForTests();
});

it.effect("yields while the OS initializes encryption and preserves async ciphertext results", () =>
  Effect.gen(function* () {
    const available = Promise.withResolvers<boolean>();
    safeStorage.isAsyncEncryptionAvailable.mockReset().mockReturnValue(available.promise);
    const encrypted = Buffer.from([0, 255, 42]);
    safeStorage.encryptStringAsync.mockReset().mockResolvedValue(encrypted);
    safeStorage.decryptStringAsync.mockReset().mockResolvedValue({
      result: "test credential",
      shouldReEncrypt: false,
    });
    const storage = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    const checking = yield* storage.isEncryptionAvailable.pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
    available.resolve(true);
    assert.isTrue(yield* Fiber.join(checking));
    assert.deepEqual(yield* storage.encryptString("test credential"), encrypted);
    assert.equal(yield* storage.decryptString(new Uint8Array(encrypted)), "test credential");
    assert.deepEqual(safeStorage.decryptStringAsync.mock.calls[0], [encrypted]);
  }),
);

it.effect("coalesces concurrent availability probes and caches a positive answer", () =>
  Effect.gen(function* () {
    const available = Promise.withResolvers<boolean>();
    safeStorage.isAsyncEncryptionAvailable.mockReset().mockReturnValue(available.promise);
    const storage = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    const first = yield* storage.isEncryptionAvailable.pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const second = yield* storage.isEncryptionAvailable.pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
    available.resolve(true);
    assert.isTrue(yield* Fiber.join(first));
    assert.isTrue(yield* Fiber.join(second));
    assert.isTrue(yield* storage.isEncryptionAvailable);
    assert.equal(
      safeStorage.isAsyncEncryptionAvailable.mock.calls.length,
      1,
      "a cached positive answer skips the underlying probe",
    );
  }),
);

it.effect("lets a later read probe again after the first caller is cancelled", () =>
  Effect.gen(function* () {
    const available = Promise.withResolvers<boolean>();
    safeStorage.isAsyncEncryptionAvailable
      .mockReset()
      .mockReturnValueOnce(available.promise)
      .mockResolvedValueOnce(true);
    const storage = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    const first = yield* storage.isEncryptionAvailable.pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
    yield* Fiber.interrupt(first);
    // The cancelled owner must have released the shared probe, so this read runs its own.
    assert.isTrue(yield* storage.isEncryptionAvailable);
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 2);
  }),
);

it.effect("retries a waiting caller when the owner of the probe is cancelled", () =>
  Effect.gen(function* () {
    const pending = Promise.withResolvers<boolean>();
    safeStorage.isAsyncEncryptionAvailable
      .mockReset()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(true);
    const storage = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    const owner = yield* storage.isEncryptionAvailable.pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
    // A second store joins the in-flight probe instead of starting its own.
    const waiter = yield* storage.isEncryptionAvailable.pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
    yield* Fiber.interrupt(owner);
    // This caller was never cancelled, so it re-probes instead of inheriting the interruption.
    assert.isTrue(yield* Fiber.join(waiter));
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 2);
  }),
);

it.effect.each(["false", "error"] as const)("does not cache an unavailable probe (%s)", (kind) =>
  Effect.gen(function* () {
    safeStorage.isAsyncEncryptionAvailable.mockReset();
    if (kind === "false") {
      safeStorage.isAsyncEncryptionAvailable.mockResolvedValueOnce(false);
    } else {
      safeStorage.isAsyncEncryptionAvailable.mockRejectedValueOnce(new Error("keychain locked"));
    }
    safeStorage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    const storage = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    if (kind === "false") {
      assert.isFalse(yield* storage.isEncryptionAvailable);
    } else {
      assert.instanceOf(
        yield* Effect.flip(storage.isEncryptionAvailable),
        ElectronSafeStorage.ElectronSafeStorageAvailabilityError,
      );
    }
    assert.isTrue(yield* storage.isEncryptionAvailable);
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 2);
  }),
);

it.effect("shares a cached positive answer across service instances in the process", () =>
  Effect.gen(function* () {
    safeStorage.isAsyncEncryptionAvailable.mockReset().mockResolvedValue(true);
    const first = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    assert.isTrue(yield* first.isEncryptionAvailable);
    const second = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    assert.isTrue(yield* second.isEncryptionAvailable);
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
  }),
);

it.effect("times out a stuck availability probe with a typed error", () =>
  Effect.gen(function* () {
    safeStorage.isAsyncEncryptionAvailable.mockReset().mockReturnValue(new Promise(() => {}));
    const storage = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    const probe = yield* storage.isEncryptionAvailable.pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("5 seconds");
    const error = yield* Fiber.join(probe);
    assert.instanceOf(error, ElectronSafeStorage.ElectronSafeStorageAvailabilityError);
    assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
  }),
);

it.effect(
  "reuses a timed-out macOS availability probe and notifies listeners once it resolves",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const available = Promise.withResolvers<boolean>();
        safeStorage.isAsyncEncryptionAvailable.mockReset().mockReturnValue(available.promise);
        const storage = yield* ElectronSafeStorage.make.pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        let notifications = 0;
        yield* storage.onEncryptionAvailable!(() => {
          notifications += 1;
        });

        const first = yield* storage.isEncryptionAvailable.pipe(
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        );
        assert.strictEqual(
          ElectronSafeStorage.getPendingEncryptionAvailabilityProbe(),
          available.promise,
        );
        yield* TestClock.adjust("5 seconds");
        assert.instanceOf(
          yield* Fiber.join(first),
          ElectronSafeStorage.ElectronSafeStorageAvailabilityError,
        );
        assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
        assert.equal(notifications, 0);
        // The native Keychain prompt is still pending even after the 5 s probe timeout.
        assert.strictEqual(
          ElectronSafeStorage.getPendingEncryptionAvailabilityProbe(),
          available.promise,
        );

        // Retrying while the Keychain prompt is still open must reuse the in-flight native probe.
        const second = yield* storage.isEncryptionAvailable.pipe(
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("5 seconds");
        assert.instanceOf(
          yield* Fiber.join(second),
          ElectronSafeStorage.ElectronSafeStorageAvailabilityError,
        );
        assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
        assert.equal(notifications, 0);

        available.resolve(true);
        yield* Effect.promise(() => Promise.resolve());
        assert.isNull(ElectronSafeStorage.getPendingEncryptionAvailabilityProbe());
        assert.equal(notifications, 1);
        assert.isTrue(yield* storage.isEncryptionAvailable);
        assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 1);
      }),
    ),
);

it.effect("does not notify recovery listeners on a normal successful probe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      safeStorage.isAsyncEncryptionAvailable.mockReset().mockResolvedValue(true);
      const storage = yield* ElectronSafeStorage.make.pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      let notifications = 0;
      yield* storage.onEncryptionAvailable!(() => {
        notifications += 1;
      });
      assert.isTrue(yield* storage.isEncryptionAvailable);
      yield* Effect.promise(() => Promise.resolve());
      assert.equal(notifications, 0);
    }),
  ),
);

it.effect("keeps async failures typed and allows availability to recover", () =>
  Effect.gen(function* () {
    const cause = new Error("OS keyring unavailable");
    safeStorage.isAsyncEncryptionAvailable
      .mockReset()
      .mockRejectedValueOnce(cause)
      .mockResolvedValue(true);
    safeStorage.encryptStringAsync.mockReset().mockRejectedValue(cause);
    safeStorage.decryptStringAsync.mockReset().mockRejectedValue(cause);
    const storage = yield* ElectronSafeStorage.make.pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    assert.instanceOf(
      yield* Effect.flip(storage.isEncryptionAvailable),
      ElectronSafeStorage.ElectronSafeStorageAvailabilityError,
    );
    assert.isTrue(yield* storage.isEncryptionAvailable);
    const encryptError = yield* Effect.flip(storage.encryptString("secret"));
    const decryptError = yield* Effect.flip(storage.decryptString(new Uint8Array()));
    assert.instanceOf(encryptError, ElectronSafeStorage.ElectronSafeStorageEncryptError);
    assert.instanceOf(decryptError, ElectronSafeStorage.ElectronSafeStorageDecryptError);
    assert.equal(encryptError.cause, cause);
    assert.equal(decryptError.cause, cause);
    assert.notInclude(encryptError.message, "secret");
  }),
);

it.effect.each(["linux", "win32"] as const)(
  "preserves the native encryption policy outside macOS (%s)",
  (platform) =>
    Effect.gen(function* () {
      safeStorage.isAsyncEncryptionAvailable.mockReset().mockResolvedValue(true);
      safeStorage.encryptStringAsync.mockReset();
      safeStorage.decryptStringAsync.mockReset();
      safeStorage.isEncryptionAvailable.mockReset().mockReturnValue(false);
      const encrypted = Buffer.from([1, 2, 3]);
      safeStorage.encryptString.mockReset().mockReturnValue(encrypted);
      safeStorage.decryptString.mockReset().mockReturnValue("test credential");
      const storage = yield* ElectronSafeStorage.make.pipe(
        Effect.provideService(HostProcess.Platform, platform),
      );
      assert.isFalse(yield* storage.isEncryptionAvailable);
      assert.equal(safeStorage.isAsyncEncryptionAvailable.mock.calls.length, 0);
      safeStorage.isEncryptionAvailable.mockReturnValue(true);
      assert.isTrue(yield* storage.isEncryptionAvailable);
      assert.deepEqual(yield* storage.encryptString("test credential"), encrypted);
      assert.equal(yield* storage.decryptString(encrypted), "test credential");
      assert.equal(safeStorage.encryptStringAsync.mock.calls.length, 0);
      assert.equal(safeStorage.decryptStringAsync.mock.calls.length, 0);
    }),
);

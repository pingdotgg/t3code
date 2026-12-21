import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/routineSpan";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<
  ElectronSafeStorageAvailabilityError,
  { readonly brand: unique symbol }
>()("ElectronSafeStorageAvailabilityError", {
  ...electronSafeStorageErrorFields,
}) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<
  ElectronSafeStorageEncryptError,
  { readonly brand: unique symbol }
>()("ElectronSafeStorageEncryptError", {
  ...electronSafeStorageErrorFields,
}) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<
  ElectronSafeStorageDecryptError,
  { readonly brand: unique symbol }
>()("ElectronSafeStorageDecryptError", {
  ...electronSafeStorageErrorFields,
}) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

/** `Option.none()` means the owner was cancelled and its waiters should retry the probe. */
type AvailabilityProbe = Deferred.Deferred<
  Option.Option<boolean>,
  ElectronSafeStorageAvailabilityError
>;

// A macOS Keychain round trip can block for a long time; give up rather than hanging callers.
const AVAILABILITY_PROBE_TIMEOUT = Duration.seconds(5);
// Positive answers hold for the lifetime of the desktop process, even across corrected service
// rebuilds, so credential reads and writes never pay another blocking Keychain round trip.
let processEncryptionAvailable = false;
// Keep a single native macOS Keychain probe across timeouts so retries do not pile up duplicate
// prompts, and still learn when the user eventually approves it.
let pendingAsyncProbe: Promise<boolean> | null = null;
let hadAvailabilityFailure = false;
const encryptionAvailableListeners = new Set<() => void>();

function markProcessEncryptionAvailable(): boolean {
  const first = !processEncryptionAvailable;
  processEncryptionAvailable = true;
  if (first && hadAvailabilityFailure) {
    hadAvailabilityFailure = false;
    for (const listener of encryptionAvailableListeners) {
      try {
        listener();
      } catch {
        // Ignore individual listener failures so remaining subscribers are still notified.
      }
    }
  }
  return first;
}

/**
 * Returns the currently in-flight macOS Keychain availability probe, or `null` when availability
 * is already cached or no native probe is pending.
 *
 * @public
 */
export const getPendingEncryptionAvailabilityProbe = (): Promise<boolean> | null =>
  processEncryptionAvailable ? null : pendingAsyncProbe;

/** @public */
export const resetEncryptionAvailabilityCacheForTests = (): void => {
  processEncryptionAvailable = false;
  pendingAsyncProbe = null;
  hadAvailabilityFailure = false;
  encryptionAvailableListeners.clear();
};

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
    readonly onEncryptionAvailable?: (
      listener: () => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  // Linux's async encryptor permits a fixed-key fallback unsuitable for credentials.
  const useAsync = platform === "darwin";
  // The probe can block on a macOS Keychain round trip, and every credential read and write asks
  // for it. Concurrent callers share one in-flight probe and remember a positive answer for the
  // life of this service. A negative answer is not cached, so callers recover once the keychain
  // unlocks.
  const probeInFlight = yield* Ref.make(Option.none<AvailabilityProbe>());
  let currentNativeProbe: Promise<boolean> | null = null;
  const startOrJoinAsyncProbe = (): Promise<boolean> => {
    if (pendingAsyncProbe !== null) {
      return pendingAsyncProbe;
    }
    const probe = Electron.safeStorage.isAsyncEncryptionAvailable();
    pendingAsyncProbe = probe;
    void probe.then(
      (available) => {
        if (pendingAsyncProbe === probe) {
          pendingAsyncProbe = null;
        }
        if (available) {
          markProcessEncryptionAvailable();
        }
      },
      () => {
        if (pendingAsyncProbe === probe) {
          pendingAsyncProbe = null;
        }
      },
    );
    return probe;
  };
  const probeEncryptionAvailability = (
    useAsync
      ? Effect.tryPromise({
          try: () => {
            const probe = startOrJoinAsyncProbe();
            currentNativeProbe = probe;
            return probe;
          },
          catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
        })
      : Effect.try({
          try: () => Electron.safeStorage.isEncryptionAvailable(),
          catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
        })
  ).pipe(
    Effect.tapError((error) =>
      Effect.gen(function* () {
        hadAvailabilityFailure = true;
        yield* Effect.logWarning("Electron safe storage availability probe failed", {
          platform,
          cause: error.cause,
        });
      }),
    ),
    Effect.timeoutOption(AVAILABILITY_PROBE_TIMEOUT),
    Effect.flatMap(
      Option.match({
        onNone: Effect.fn("ElectronSafeStorage.availabilityProbeTimeout")(function* () {
          hadAvailabilityFailure = true;
          yield* Effect.logWarning("Electron safe storage availability probe timed out", {
            platform,
            timeoutMs: Duration.toMillis(AVAILABILITY_PROBE_TIMEOUT),
          });
          return yield* new ElectronSafeStorageAvailabilityError({
            cause: new Error("Timed out checking Electron safe storage availability."),
          });
        }),
        onSome: Effect.succeed,
      }),
    ),
    Effect.withSpan("ElectronSafeStorage.isEncryptionAvailable"),
  );

  return ElectronSafeStorage.of({
    isEncryptionAvailable: Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        for (;;) {
          if (processEncryptionAvailable) return true;
          // The claim and its cleanup are uninterruptible, so a cancellation can never leave the
          // shared reference pointing at a probe nobody runs.
          const deferred = yield* Deferred.make<
            Option.Option<boolean>,
            ElectronSafeStorageAvailabilityError
          >();
          // Only the first caller claims the probe; the rest await its outcome instead of running a
          // second Keychain round trip when the first answers `false` or rejects.
          const [owned, current] = yield* Ref.modify(
            probeInFlight,
            (
              current,
            ): readonly [
              readonly [boolean, Option.Option<AvailabilityProbe>],
              Option.Option<AvailabilityProbe>,
            ] =>
              Option.isSome(current)
                ? [[false, current], current]
                : [[true, Option.some(deferred)], Option.some(deferred)],
          );
          if (!owned) {
            // A waiter's own cancellation cancels only that waiter.
            const outcome = yield* restore(Deferred.await(Option.getOrThrow(current)));
            if (Option.isSome(outcome)) return outcome.value;
            // The owner was cancelled; claim the probe instead of inheriting its interruption.
            continue;
          }
          const exit = yield* Effect.exit(
            restore(
              probeEncryptionAvailability.pipe(
                Effect.tap((available) =>
                  Effect.gen(function* () {
                    if (!available) return;
                    const first = markProcessEncryptionAvailable();
                    if (first) {
                      yield* Effect.logDebug(
                        "Cached Electron safe storage encryption availability",
                        {
                          platform,
                        },
                      );
                    }
                  }),
                ),
              ),
            ),
          );
          yield* Ref.set(probeInFlight, Option.none());
          if (Exit.isSuccess(exit)) {
            currentNativeProbe = null;
            yield* Deferred.succeed(deferred, Option.some(exit.value));
            return exit.value;
          }
          if (Cause.hasInterruptsOnly(exit.cause)) {
            if (currentNativeProbe !== null && pendingAsyncProbe === currentNativeProbe) {
              pendingAsyncProbe = null;
            }
            currentNativeProbe = null;
            // Tell waiters to retry rather than interrupting callers nobody cancelled.
            yield* Deferred.succeed(deferred, Option.none());
            return yield* exit;
          }
          currentNativeProbe = null;
          yield* Deferred.failCause(deferred, exit.cause);
          return yield* exit;
        }
      }),
    ),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function (value) {
      if (!useAsync)
        return Effect.try({
          try: () => Electron.safeStorage.encryptString(value),
          catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
        });
      return Effect.tryPromise({
        try: () => Electron.safeStorage.encryptStringAsync(value),
        catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
      });
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString", {
      attributes: routineSpan,
    })(function (value) {
      if (!useAsync)
        return Effect.try({
          try: () => Electron.safeStorage.decryptString(Buffer.from(value)),
          catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
        });
      return Effect.tryPromise({
        try: () => Electron.safeStorage.decryptStringAsync(Buffer.from(value)),
        catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
      }).pipe(Effect.map(({ result }) => result));
    }),
    selectedStorageBackend: Effect.sync(() => {
      if (platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
    onEncryptionAvailable: Effect.fn("ElectronSafeStorage.onEncryptionAvailable")(
      function (listener) {
        return Effect.acquireRelease(
          Effect.sync(() => {
            encryptionAvailableListeners.add(listener);
          }),
          () =>
            Effect.sync(() => {
              encryptionAvailableListeners.delete(listener);
            }),
        ).pipe(Effect.asVoid);
      },
    ),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);

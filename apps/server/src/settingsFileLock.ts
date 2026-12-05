import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { lock } from "proper-lockfile";

const STALE_MS = 10_000;

class SettingsLockError extends Schema.TaggedError<SettingsLockError>()("SettingsLockError", {
  cause: Schema.Defect(),
}) {
  get heldElsewhere() {
    return Predicate.hasProperty(this.cause, "code") && this.cause.code === "ELOCKED";
  }
}

/**
 * Serializes settings read-modify-writes across processes. The server's semaphore cannot
 * see `t3` CLI commands, so without this a save from one replaces the other's.
 */
export const withSettingsFileLock =
  <E2>(settingsPath: string, onLockFailure: (cause: unknown, heldElsewhere: boolean) => E2) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs
        .makeDirectory(path.dirname(settingsPath), { recursive: true })
        .pipe(Effect.mapError((cause) => onLockFailure(cause, false)));
      const acquire = Effect.tryPromise({
        try: () =>
          lock(settingsPath, {
            realpath: false,
            stale: STALE_MS,
            // The default throws from a timer, which would crash the server.
            onCompromised: () => {},
          }),
        catch: (cause) => new SettingsLockError({ cause }),
      }).pipe(
        // Waits past the stale window so a lock left by a crashed process is taken over.
        Effect.retry({
          while: (error) => error.heldElsewhere,
          schedule: Schedule.spaced("50 millis"),
          times: (STALE_MS * 1.5) / 50,
        }),
        Effect.mapError((error) => onLockFailure(error.cause, error.heldElsewhere)),
      );
      return yield* Effect.acquireUseRelease(
        acquire,
        () => effect,
        (release) => Effect.promise(() => release().catch(() => undefined)),
      );
    });

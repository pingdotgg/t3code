// oxlint-disable effecttsgo/node-builtin-import -- Credential leases coordinate Node server processes.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { lock } from "proper-lockfile";
import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";

type LeaseCheck = Effect.Effect<void, ProviderSetupError>;
export type SessionLockTask<A, E, R> =
  | Effect.Effect<A, E, R>
  | ((assertHeld: LeaseCheck, reacquire: LeaseCheck) => Effect.Effect<A, E, R>);

/** Keep rotating tokens and their active profile atomic across servers sharing a secret store. */
export const withChatGptSessionLock = <A, E, R>(
  directory: string | undefined,
  key: string,
  instanceId: ProviderInstanceId,
  task: SessionLockTask<A, E, R>,
  lockFile: typeof lock = lock,
): Effect.Effect<A, E | ProviderSetupError, R> => {
  const failure = () =>
    new ProviderSetupError({
      instanceId,
      operation: "credential-lock",
      detail: "Could not lock the ChatGPT connection for an update. Try again.",
    });
  if (!directory)
    return typeof task === "function" ? task(Effect.void, Effect.fail(failure())) : task;
  const file = NodePath.join(directory, `${key}.bin`);
  return Effect.scoped(
    Effect.gen(function* () {
      // Like server ownership, an empty SQLite file holds an OS lock through async renames
      // even if a process sleeps past the lease. Keep the lease for older servers.
      const db = yield* Effect.acquireRelease(
        Effect.try({ try: () => new NodeSqlite.DatabaseSync(`${file}.sqlite`), catch: failure }),
        (db) => Effect.sync(() => db.close()),
      );
      const compromised = yield* Deferred.make<never, ProviderSetupError>();
      const services = yield* Effect.context<never>();
      let exclusive = false;
      let lost = false;
      const assertHeld = Effect.suspend(() => (lost ? Effect.fail(failure()) : Effect.void));
      const acquire = Effect.acquireRelease(
        Effect.tryPromise({
          try: () => {
            if (!exclusive) {
              db.exec("BEGIN EXCLUSIVE");
              exclusive = true;
            }
            lost = false;
            return lockFile(file, {
              realpath: false,
              stale: 120_000,
              update: 10_000,
              onCompromised: () => {
                lost = true;
                Effect.runSyncWith(services)(Deferred.fail(compromised, failure()));
              },
            });
          },
          catch: failure,
        }),
        (release) => Effect.promise(() => release().catch(() => undefined)),
      );
      yield* acquire.pipe(Effect.retry({ times: 80, schedule: Schedule.spaced("500 millis") }));
      const reacquire = Effect.suspend(() => (lost ? acquire : Effect.fail(failure()))).pipe(
        Scope.provide(yield* Effect.scope),
        Effect.asVoid,
      );
      // A task given the lease checks owns them and may reacquire; racing it would discard
      // that recovery and interrupt a single-use refresh exchange mid-flight.
      if (typeof task === "function") return yield* task(assertHeld, reacquire);
      return yield* Effect.raceFirst(task, Deferred.await(compromised));
    }),
  );
};

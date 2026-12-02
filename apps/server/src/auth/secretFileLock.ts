// @effect-diagnostics nodeBuiltinImport:off - Secret locks coordinate Node server processes.
import * as NodePath from "node:path";
import { lock } from "proper-lockfile";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/** Keep a secret's read-modify-write atomic across processes sharing a secret store. */
export const withSecretFileLock = <A, E, R, L>(
  directory: string | undefined,
  name: string,
  failure: (cause: unknown) => L,
  task: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | L, R> => {
  if (!directory) return task;
  return Effect.scoped(
    Effect.gen(function* () {
      const compromised = yield* Deferred.make<never, L>();
      const services = yield* Effect.context<never>();
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            lock(NodePath.join(directory, `${name}.bin`), {
              realpath: false,
              stale: 120_000,
              update: 10_000,
              retries: { retries: 80, factor: 1, minTimeout: 500, maxTimeout: 500 },
              onCompromised: (cause) =>
                Effect.runSyncWith(services)(Deferred.fail(compromised, failure(cause))),
            }),
          catch: failure,
        }),
        (release) => Effect.promise(() => release()).pipe(Effect.ignore),
      );
      return yield* Effect.raceFirst(task, Deferred.await(compromised));
    }),
  );
};

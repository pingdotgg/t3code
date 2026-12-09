import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { awaitAtomResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { forkUpdateTargetFor, isForkBuildVersion } from "@t3tools/shared/forkBuild";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { findEnvironmentUpdate } from "./environment-maintenance";

export interface EnvironmentReleaseCheck {
  readonly fromVersion: string;
  readonly targetVersion: string | null;
}

export class EnvironmentUpdateCheckError extends Schema.TaggedError<EnvironmentUpdateCheckError>()(
  "EnvironmentUpdateCheckError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const asError = (cause: unknown) =>
  new EnvironmentUpdateCheckError({
    message:
      cause instanceof Error
        ? (errorDisplayMessage(cause, m) ?? cause.message)
        : m(msg("Could not check for updates.")),
    cause,
  });

const timedOut = () =>
  new EnvironmentUpdateCheckError({
    message: m(msg("Checking for updates timed out. Try again.")),
  });

/**
 * Looks up the newest T3 Code release for one environment. The atom is not
 * kept alive, so leaving the screen interrupts the lookup and aborts its fetch.
 * The argument reads the server version, which an outdated server only
 * reports through a separate description request.
 */
export const environmentReleaseCheckAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.fn((readServerVersion: () => Promise<string>, get) =>
    Effect.gen(function* () {
      const fromVersion = yield* Effect.tryPromise({ try: readServerVersion, catch: asError });
      // A host built from a fork follows its repository, which only the host can read.
      if (isForkBuildVersion(fromVersion)) {
        const forkStatus = serverEnvironment.forkStatus({ environmentId, input: {} });
        get.registry.refresh(forkStatus);
        const status = yield* awaitAtomResult(get.registry, forkStatus).pipe(
          Effect.mapError(asError),
          Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(timedOut()) }),
        );
        // No commit means the host could not read the repository, not that it is current.
        if (status?.head === undefined) {
          return yield* new EnvironmentUpdateCheckError({
            message: m(msg("This machine could not read its fork's repository. Try again.")),
          });
        }
        return {
          fromVersion,
          targetVersion: forkUpdateTargetFor(fromVersion, status.head),
        } satisfies EnvironmentReleaseCheck;
      }
      const targetVersion = yield* Effect.tryPromise({
        try: (signal) => findEnvironmentUpdate(fromVersion, signal),
        catch: asError,
      }).pipe(
        Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(timedOut()) }),
      );
      return { fromVersion, targetVersion } satisfies EnvironmentReleaseCheck;
    }),
  ).pipe(Atom.withLabel(`mobile:environment-release-check:${environmentId}`)),
);

export function releaseCheckValue(
  result: AsyncResult.AsyncResult<EnvironmentReleaseCheck, Error>,
): EnvironmentReleaseCheck | null {
  return AsyncResult.getOrElse(result, () => null);
}

export function releaseCheckError(
  result: AsyncResult.AsyncResult<EnvironmentReleaseCheck, Error>,
): string | null {
  if (!AsyncResult.isFailure(result) || result.waiting) return null;
  return Option.getOrNull(AsyncResult.error(result))?.message ?? null;
}

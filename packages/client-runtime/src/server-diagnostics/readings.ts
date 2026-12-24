import type { AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, mSource, msg } from "gt-i18n";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { errorDisplayMessage } from "../errors/index.ts";
import { resolveUsageAccess } from "../state/usageAccess.ts";

/** What one environment answered, or why it did not. */
export interface DiagnosticsReading<A> {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly isPending: boolean;
  /** Why this client may not read it, in the source language. */
  readonly denied: string | null;
  readonly cause: Cause.Cause<unknown> | null;
  readonly data: A | null;
}

/** Reads one diagnostics query from several environments, asking only those that allow it. */
export function createDiagnosticsReadingsAtom<A>(options: {
  readonly label: string;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly query: (environmentId: EnvironmentId) => Atom.Atom<AsyncResult.AsyncResult<A, unknown>>;
}) {
  const family = Atom.family((key: string) => {
    const ids = JSON.parse(key) as EnvironmentId[];
    return Atom.make((get): ReadonlyArray<DiagnosticsReading<A>> => {
      const presentations = get(options.presentationsAtom);
      return ids.flatMap((environmentId) => {
        const presentation = presentations.get(environmentId);
        if (presentation === undefined) return [];
        const session = get(options.sessionStateAtom(environmentId));
        const access = resolveUsageAccess({
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(session, () => null),
          hasSessionError: session._tag === "Failure",
        });
        const reading = {
          environmentId,
          label: presentation.entry.target.label,
          machine: resolveEnvironmentMachineKind(presentation.serverConfig),
          isPending: access.isPending,
          denied: access.error,
          cause: null,
          data: null,
        };
        if (!access.canReadDiagnostics) return [reading];
        const result = get(options.query(environmentId));
        return [
          {
            ...reading,
            isPending: result.waiting || result._tag === "Initial",
            cause: result._tag === "Failure" ? result.cause : null,
            data: AsyncResult.getOrElse(result, () => null),
          },
        ];
      });
    }).pipe(Atom.withLabel(`${options.label}:${key}`));
  });
  return (environmentIds: ReadonlyArray<EnvironmentId>) => family(JSON.stringify(environmentIds));
}

/** Why an environment has nothing newer to show, or null. */
export function readingProblem(
  reading: DiagnosticsReading<unknown>,
  resolve: M = mSource,
): string | null {
  if (reading.denied !== null) return resolve(reading.denied);
  if (reading.cause === null) return null;
  if (Cause.hasInterruptsOnly(reading.cause)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const error = Cause.squash(reading.cause);
  const text = error instanceof Error ? (errorDisplayMessage(error, resolve) ?? error.message) : "";
  return text.trim() || resolve(msg("The environment request failed."));
}

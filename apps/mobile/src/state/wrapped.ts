import { useAtomValue } from "@effect/atom-react";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import type { EnvironmentId, WrappedSummary, WrappedSummaryInput } from "@t3tools/contracts";
import {
  mergeWrappedSummaries,
  type EnvironmentWrapped,
  type WrappedMergedSummary,
} from "@t3tools/shared/wrappedMerge";
import { AsyncResult, Atom } from "effect/reactivity";
import { mSource } from "gt-react-native";

import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export interface EnvironmentWrappedStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly hasError: boolean;
  readonly summary: WrappedSummary | null;
}

const wrappedByKeyAtom = Atom.family((key: string) =>
  Atom.make((get): readonly EnvironmentWrappedStatus[] => {
    const input = JSON.parse(key) as WrappedSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);
    const statuses: EnvironmentWrappedStatus[] = [];

    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isPending: access.isPending,
          isConnected,
          canReadDiagnostics: false,
          hasError: isConnected && !access.isPending,
          summary: null,
        });
        continue;
      }
      const result = get(
        serverEnvironment.wrappedSummary({
          environmentId,
          input,
        }),
      );
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        isPending: result.waiting,
        isConnected,
        canReadDiagnostics: true,
        hasError: result._tag === "Failure",
        summary: AsyncResult.getOrElse(result, () => null),
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`mobile-wrapped:${key}`)),
);

export interface WrappedMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isConnected: boolean;
}

const wrappedMachinesAtom = Atom.make((get): readonly WrappedMachine[] => {
  const machines: WrappedMachine[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    machines.push({
      environmentId,
      label: presentation.entry.target.label,
      isConnected: presentation.connection.phase === "connected",
    });
  }
  return machines;
}).pipe(Atom.withLabel("mobile-wrapped:machines"));

export function useWrappedMachines(): readonly WrappedMachine[] {
  return useAtomValue(wrappedMachinesAtom);
}

export interface WrappedView {
  readonly merged: WrappedMergedSummary | null;
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly isPending: boolean;
}

export function useWrapped(year: number, timeZone: string): WrappedView {
  const key = JSON.stringify({ year, timeZone } satisfies WrappedSummaryInput);
  const environments = useAtomValue(wrappedByKeyAtom(key));
  const ready: EnvironmentWrapped[] = [];
  let isPending = false;

  for (const env of environments) {
    // A machine that is not connected is left out of the recap, so it must not hold the spinner.
    if (env.isPending && env.isConnected) isPending = true;
    if (env.summary !== null) {
      ready.push({
        environmentId: env.environmentId,
        label: env.label,
        summary: env.summary,
      });
    }
  }

  return {
    merged: ready.length > 0 ? mergeWrappedSummaries(ready, year, timeZone) : null,
    environments,
    isPending,
  };
}

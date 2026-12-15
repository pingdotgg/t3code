import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, WrappedSummary, WrappedSummaryInput } from "@t3tools/contracts";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import {
  mergeWrappedSummaries,
  type EnvironmentWrapped,
  type WrappedMergedSummary,
} from "@t3tools/shared/wrappedMerge";
import { buildWrappedStoryModel, type WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { AsyncResult, Atom } from "effect/reactivity";
import { useContext } from "react";

import { mSource } from "gt-react";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const WRAPPED_YEAR = 2026;

export function resolveWrappedTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export interface EnvironmentWrappedStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly summary: WrappedSummary | null;
}

export interface WrappedView {
  readonly merged: WrappedMergedSummary | null;
  readonly storyModel: WrappedStoryModel | null;
  readonly environments: readonly EnvironmentWrappedStatus[];
  readonly isPending: boolean;
}

const wrappedViewByKeyAtom = Atom.family((key: string) =>
  Atom.make((get): WrappedView => {
    const input = JSON.parse(key) as WrappedSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);
    const environments: EnvironmentWrappedStatus[] = [];
    const ready: EnvironmentWrapped[] = [];
    let isPending = false;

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
        environments.push({
          environmentId,
          label: presentation.entry.target.label,
          isPending: false,
          isConnected,
          canReadDiagnostics: false,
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
      const summary = AsyncResult.getOrElse(result, () => null);
      if (result.waiting) isPending = true;
      if (summary !== null) {
        ready.push({
          environmentId,
          label: presentation.entry.target.label,
          summary,
        });
      }
      environments.push({
        environmentId,
        label: presentation.entry.target.label,
        isPending: result.waiting,
        isConnected,
        canReadDiagnostics: true,
        summary,
      });
    }

    const merged =
      ready.length > 0 ? mergeWrappedSummaries(ready, input.year, input.timeZone) : null;
    const storyModel = merged !== null ? buildWrappedStoryModel(merged) : null;

    return {
      merged,
      storyModel,
      environments,
      isPending,
    };
  }).pipe(Atom.withLabel(`web-wrapped:${key}`)),
);

export function useWrapped(year: number, timeZone: string): WrappedView {
  const key = JSON.stringify({ year, timeZone } satisfies WrappedSummaryInput);
  return useAtomValue(wrappedViewByKeyAtom(key));
}

export function usePrefetchWrapped(
  year: number = WRAPPED_YEAR,
  timeZone: string = resolveWrappedTimeZone(),
): () => void {
  const registry = useContext(RegistryContext);
  return () => {
    const key = JSON.stringify({ year, timeZone } satisfies WrappedSummaryInput);
    registry.get(wrappedViewByKeyAtom(key));
  };
}

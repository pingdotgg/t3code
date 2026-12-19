import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, WrappedSummary, WrappedSummaryInput } from "@t3tools/contracts";
import {
  type ConnectionRoute,
  connectionRouteId,
  connectionRoutes,
} from "@t3tools/client-runtime/connection";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import {
  mergeWrappedSummaries,
  type EnvironmentWrapped,
  type WrappedMergedSummary,
} from "@t3tools/shared/wrappedMerge";
import { buildWrappedStoryModel, type WrappedStoryModel } from "@t3tools/shared/wrappedStoryModel";
import { AsyncResult, Atom } from "effect/reactivity";

import { mSource } from "gt-react";
import { ensureHorizonFonts } from "../components/wrapped/horizonCard";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const WRAPPED_YEAR = 2026;

let cachedWrappedTimeZone: string | null = null;

export function resolveWrappedTimeZone(): string {
  if (cachedWrappedTimeZone === null) {
    cachedWrappedTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  return cachedWrappedTimeZone;
}

export interface EnvironmentWrappedStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly activeRoute: ConnectionRoute | null;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly hasError: boolean;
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
      const routes = connectionRoutes(presentation.entry);
      const prepared = get(environmentSession.preparedConnectionAtom(environmentId));
      const activeRouteId =
        isConnected && prepared._tag === "Success" && prepared.value._tag === "Some"
          ? connectionRouteId(prepared.value.value.target)
          : null;
      const activeRoute =
        (activeRouteId !== null
          ? routes.find((route) => connectionRouteId(route.target) === activeRouteId)
          : undefined) ??
        routes[0] ??
        null;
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
        if (access.isPending) isPending = true;
        environments.push({
          environmentId,
          label: presentation.entry.target.label,
          activeRoute,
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
        activeRoute,
        isPending: result.waiting,
        isConnected,
        canReadDiagnostics: true,
        hasError: result._tag === "Failure",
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

const mountedPrefetchKeys = new Set<string>();

export function prefetchWrapped(
  year: number = WRAPPED_YEAR,
  timeZone: string = resolveWrappedTimeZone(),
): void {
  void ensureHorizonFonts();
  const key = JSON.stringify({ year, timeZone } satisfies WrappedSummaryInput);
  if (mountedPrefetchKeys.has(key)) return;
  mountedPrefetchKeys.add(key);
  appAtomRegistry.mount(wrappedViewByKeyAtom(key));
}

export function useWrapped(year: number, timeZone: string): WrappedView {
  const key = JSON.stringify({ year, timeZone } satisfies WrappedSummaryInput);
  return useAtomValue(wrappedViewByKeyAtom(key));
}

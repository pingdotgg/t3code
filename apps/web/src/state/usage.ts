import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope, AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import { isExpectedOffline } from "@t3tools/client-runtime/state/presentation";
import {
  createUsageLimitsRefreshAtoms,
  refreshUsage,
  usageSummaryInput,
} from "@t3tools/client-runtime/state/usage";
import {
  hasPendingUsageAccessPrompt,
  resolveUsageAccess,
  unansweredUsageAccessRequests,
  type UsageAccessPromptCheckInput,
} from "@t3tools/client-runtime/state/usage-access";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, mSource, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import type { MergedUsage } from "@t3tools/shared/usageMerge";
import {
  sameReadonlySet,
  selectEnvironmentUsage,
  selectNextRetainedUsage,
  type EnvironmentUsageStatus,
  type RetainedUsageSnapshot,
} from "@t3tools/client-runtime/state/usage-selection";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentProvidersIgnoringCheckedAtAtom, serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

export const usageLimitsRefresh = createUsageLimitsRefreshAtoms({
  server: serverEnvironment,
  presentations: environmentPresentations,
  labelPrefix: "web-usage",
});

export const providerInstanceLimitsAutoRefreshAtom = Atom.family((key: string) => {
  const [environmentId, instanceId] = JSON.parse(key) as [EnvironmentId, ProviderInstanceId];
  return Atom.make((get) => {
    void usageLimitsRefresh.refreshProviderInstanceLimits(get.registry, environmentId, instanceId, {
      automatic: true,
    });
  }).pipe(Atom.withLabel(`web-usage:instance-limits-auto-refresh:${key}`));
});

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
          isExpectedOffline: isExpectedOffline(presentation),
        },
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          pinned: presentation.entry.pinned === true,
          isConnected,
          ...access,
          accessRequests: [],
          summary: null,
        });
        continue;
      }
      const result = get(
        serverEnvironment.usageSummary({
          environmentId,
          input: usageSummaryInput(
            input,
            get(serverEnvironment.usageModelFilterAtom(environmentId)),
          ),
        }),
      );
      const summary = AsyncResult.getOrElse(result, () => null);
      statuses.push({
        environmentId,
        label: presentation.entry.target.label,
        pinned: presentation.entry.pinned === true,
        isPending: result.waiting,
        canReadDiagnostics: true,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
        isConnected,
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:window:${windowKey}`)),
);

const usageEnvironmentsOnlyAtom = Atom.make((get): readonly EnvironmentUsageStatus[] => {
  const statuses: EnvironmentUsageStatus[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    statuses.push({
      environmentId,
      label: presentation.entry.target.label,
      pinned: presentation.entry.pinned === true,
      isPending: false,
      canReadDiagnostics: false,
      accessRequests: [],
      isConnected: presentation.connection.phase === "connected",
      error: null,
      summary: null,
    });
  }
  return statuses;
}).pipe(Atom.withLabel("web-usage:environments-only"));

/** Whether any connected environment may still have an enabled agent awaiting a usage access decision. */
export const usageAccessPendingAtom = Atom.make((get): boolean => {
  const checks: UsageAccessPromptCheckInput[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (presentation.connection.phase !== "connected") continue;
    const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    const providers = get(environmentProvidersIgnoringCheckedAtAtom(environmentId));
    checks.push({
      connectionPhase: presentation.connection.phase,
      session:
        sessionResult._tag === "Failure" ? null : AsyncResult.getOrElse(sessionResult, () => null),
      config: settings !== null && providers !== null ? { settings, providers } : null,
    });
  }
  return hasPendingUsageAccessPrompt(checks);
}).pipe(Atom.withLabel("web-usage:access-pending"));

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly isPending: boolean;
  readonly shown: {
    readonly window: UsageSummaryInput;
    readonly merged: MergedUsage;
    readonly environments: readonly EnvironmentUsageStatus[];
  } | null;
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
  enabled = true,
): UsageView {
  const windowKey = enabled
    ? JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        resolution: input.resolution,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      })
    : "";
  const atom = enabled ? usageByWindowAtom(windowKey) : usageEnvironmentsOnlyAtom;
  const marked = useAtomValue(atom);
  const m = useMessages();
  const locale = useLocale();
  const derive = () => ({
    marked,
    locale,
    ...selectEnvironmentUsage(
      marked.map((environment) =>
        environment.error === null ? environment : { ...environment, error: m(environment.error) },
      ),
      selectedEnvironmentIds,
      hiddenProviders,
    ),
  });
  // Identity-based render sync needs a derivation retained by inputs across renders.
  const [derived, setDerived] = useState(derive);
  let current = derived;
  if (
    derived.marked !== marked ||
    derived.locale !== locale ||
    !sameReadonlySet(derived.selectedEnvironmentIds, selectedEnvironmentIds) ||
    !sameReadonlySet(derived.hiddenProviders, hiddenProviders)
  ) {
    current = derive();
    setDerived(current);
  }
  const { environments, selectedEnvironments, merged } = current;

  const refresh = (nextInput?: UsageSummaryInput) => {
    if (!enabled) return Promise.resolve();
    return refreshUsage({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentIds: selectedEnvironments
        .filter(
          (environment) =>
            environment.canReadDiagnostics &&
            readEnvironmentScope(environment.environmentId, AuthDiagnosticsReadScope),
        )
        .map(({ environmentId }) => environmentId),
      input: nextInput ?? (JSON.parse(windowKey) as UsageSummaryInput),
    });
  };

  const [lastAnswered, setLastAnswered] = useState<RetainedUsageSnapshot | null>(null);
  const retained = enabled
    ? selectNextRetainedUsage({
        previous: lastAnswered,
        window: input,
        merged,
        selectedEnvironments,
        selectedEnvironmentIds,
        hiddenProviders,
      })
    : { isPending: false, isPartial: false, nextRetained: lastAnswered, shown: null };
  if (retained.nextRetained !== lastAnswered) {
    setLastAnswered(retained.nextRetained);
  }

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending: retained.isPending,
    shown: retained.shown,
    isPartial: retained.isPartial,
    refresh,
  };
}

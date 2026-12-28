import { useAtomValue } from "@effect/atom-react";
import { isExpectedOffline } from "@t3tools/client-runtime/state/presentation";
import {
  refreshUsage,
  usageSummaryInput,
  withoutUsageProviders,
} from "@t3tools/client-runtime/state/usage";
import {
  hasPendingUsageAccessPrompt,
  resolveUsageAccess,
  unansweredUsageAccessRequests,
  type UsageAccessPromptCheckInput,
} from "@t3tools/client-runtime/state/usage-access";
import {
  selectNextRetainedUsage,
  type RetainedUsageSnapshot,
  type UsageDisplaySnapshot,
} from "@t3tools/client-runtime/state/usage-selection";
import { AuthDiagnosticsReadScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageAccessRequest,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-i18n";
import { useMemo, useState } from "react";

import { useMessages } from "../i18n/messages.ts";
import {
  environmentPresentations,
  presentationsWithProvidersIgnoringCheckedAtAtom,
} from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  sessionHasScope,
} from "./server.ts";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
      const label = presentation.entry.target.label;
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
          isExpectedOffline: isExpectedOffline(presentation),
        },
        // English: useUsage resolves it, and this atom outlives a language switch.
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label,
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
        label,
        isPending: result.waiting,
        isConnected,
        canReadDiagnostics: true,
        accessRequests:
          (summary?.accessRequests?.length ?? 0) === 0
            ? []
            : unansweredUsageAccessRequests({
                canAnswer: sessionHasScope(sessionResult, AuthProvidersManageScope),
                summary,
                config: get(serverEnvironment.configValueAtom(environmentId)),
              }),
        error: result._tag === "Failure" ? msg("This environment could not report usage.") : null,
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`nitro:usage:window:${windowKey}`)),
);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly shown: UsageDisplaySnapshot<EnvironmentUsageStatus> | null;
  readonly isPending: boolean;
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

const usageEnvironmentsOnlyAtom = Atom.make((get): readonly EnvironmentUsageStatus[] => {
  const statuses: EnvironmentUsageStatus[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    statuses.push({
      environmentId,
      label: presentation.entry.target.label,
      isPending: false,
      isConnected: presentation.connection.phase === "connected",
      canReadDiagnostics: false,
      accessRequests: [],
      error: null,
      summary: null,
    });
  }
  return statuses;
}).pipe(Atom.withLabel("nitro:usage:environments-only"));

/**
 * Whether a connected environment may still have agents to ask about. Limits doesn't load usage, so
 * it does only then, to ask first.
 */
export const usageAccessPendingAtom = Atom.make((get): boolean => {
  const presentations = get(presentationsWithProvidersIgnoringCheckedAtAtom);
  const environments: UsageAccessPromptCheckInput[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
    environments.push({
      connectionPhase: presentation.connection.phase,
      session:
        sessionResult._tag === "Failure" ? null : AsyncResult.getOrElse(sessionResult, () => null),
      config: presentation.serverConfig,
    });
  }
  return hasPendingUsageAccessPrompt(environments);
}).pipe(Atom.withLabel("nitro:usage:access-pending"));

const EMPTY_MERGED_USAGE = mergeUsage([], USAGE_CONTRACT_VERSION);

/** Usage for `input` from every selected environment, merged like the other clients. */
export function useUsage(
  input: UsageSummaryInput | null,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  enabled = true,
): UsageView {
  const active = enabled && input !== null;
  const windowKey = active
    ? JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        resolution: input.resolution,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      })
    : "";
  const messages = useMessages();
  const markedEnvironments = useAtomValue(
    active ? usageByWindowAtom(windowKey) : usageEnvironmentsOnlyAtom,
  );
  const environments = useMemo(
    () =>
      markedEnvironments.map((environment) =>
        environment.error === null
          ? environment
          : { ...environment, error: messages(environment.error) },
      ),
    [markedEnvironments, messages],
  );
  const selectedEnvironments = useMemo(
    () =>
      withoutUsageProviders(
        selectedEnvironmentIds === null
          ? environments
          : environments.filter(({ environmentId }) => selectedEnvironmentIds.has(environmentId)),
        hiddenProviders,
      ),
    [environments, selectedEnvironmentIds, hiddenProviders],
  );
  const merged = useMemo(() => {
    if (!active) return EMPTY_MERGED_USAGE;
    const answered: EnvironmentUsage[] = selectedEnvironments.flatMap((environment) =>
      environment.summary === null
        ? []
        : [
            {
              environmentId: environment.environmentId,
              label: environment.label,
              summary: environment.summary,
            },
          ],
    );
    return mergeUsage(answered, USAGE_CONTRACT_VERSION);
  }, [active, selectedEnvironments]);

  const refresh = (nextInput?: UsageSummaryInput) => {
    const resolved = nextInput ?? input;
    if (resolved === null) return Promise.resolve();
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
      input: resolved,
    });
  };

  const [retained, setRetained] = useState<RetainedUsageSnapshot<EnvironmentUsageStatus> | null>(
    null,
  );
  const retention = active
    ? selectNextRetainedUsage({
        previous: retained,
        window: input,
        merged,
        selectedEnvironments,
        selectedEnvironmentIds,
        hiddenProviders,
      })
    : null;
  if (retention !== null && retention.nextRetained !== retained) {
    setRetained(retention.nextRetained);
  }

  return {
    merged,
    environments,
    selectedEnvironments,
    shown: retention?.shown ?? null,
    isPending: retention?.isPending ?? false,
    isPartial: retention?.isPartial ?? false,
    refresh,
  };
}

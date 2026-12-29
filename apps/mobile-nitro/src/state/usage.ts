import { useAtomValue } from "@effect/atom-react";
import {
  refreshUsage,
  usageSummaryInput,
  withoutUsageProviders,
} from "@t3tools/client-runtime/state/usage";
import {
  mayAskForUsageAccess,
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import { leftOutPresentationIds } from "@t3tools/client-runtime/state/workspace";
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
import { useMemo } from "react";

import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "./environments.ts";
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
  /** Often offline and not answering while another machine can, see `leftOutEnvironmentIds`. */
  readonly isLeftOut?: boolean;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

const usageByWindowAtom = Atom.family((windowKey: string) =>
  Atom.make((get): readonly EnvironmentUsageStatus[] => {
    const input = JSON.parse(windowKey) as UsageSummaryInput;
    const presentations = get(environmentPresentations.presentationsAtom);
    const leftOut = leftOutPresentationIds(presentations);
    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const label = presentation.entry.target.label;
      const isConnected = presentation.connection.phase === "connected";
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
        },
        // English: useUsage resolves it, and this atom outlives a language switch.
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label,
          isConnected,
          isLeftOut: leftOut.has(environmentId),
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
        isLeftOut: leftOut.has(environmentId),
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
  readonly isPending: boolean;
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
export const usageAccessPendingAtom = Atom.make((get): boolean =>
  [...get(environmentPresentations.presentationsAtom)].some(([environmentId, { connection }]) => {
    if (connection.phase !== "connected") return false;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    return (
      sessionHasScope(session, AuthDiagnosticsReadScope) &&
      sessionHasScope(session, AuthProvidersManageScope) &&
      mayAskForUsageAccess(get(serverEnvironment.configValueAtom(environmentId)))
    );
  }),
).pipe(Atom.withLabel("nitro:usage:access-pending"));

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

  const answered = selectedEnvironments.some((environment) => environment.summary !== null);
  const stillReporting = selectedEnvironments.some(
    (environment) => environment.summary === null && environment.error === null,
  );
  return {
    merged,
    environments,
    selectedEnvironments,
    isPending: !answered && stillReporting,
    refresh,
  };
}

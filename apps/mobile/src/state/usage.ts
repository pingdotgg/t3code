import { AuthProvidersManageScope, AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageAccessRequest,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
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
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, useMessages } from "gt-react-native";
import { use, useCallback, useMemo, useState } from "react";

import { useAtomValueWhileVisible } from "../features/home/home-route-visibility";
import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { appAtomRegistry } from "./atom-registry";
import {
  environmentPresentations,
  presentationsWithProvidersIgnoringCheckedAtAtom,
} from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";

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
    const presentations = get(environmentPresentations.presentationsAtom);

    const statuses: EnvironmentUsageStatus[] = [];
    for (const [environmentId, presentation] of presentations) {
      const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
      const access = resolveUsageAccess(
        {
          connectionPhase: presentation.connection.phase,
          session: AsyncResult.getOrElse(sessionResult, () => null),
          hasSessionError: sessionResult._tag === "Failure",
          isExpectedOffline: isExpectedOffline(presentation),
        },
        // English: the screen resolves it, and this atom outlives a language switch.
        mSource,
      );
      if (!access.canReadDiagnostics) {
        statuses.push({
          environmentId,
          label: presentation.entry.target.label,
          isConnected: presentation.connection.phase === "connected",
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
        isPending: result.waiting,
        isConnected: presentation.connection.phase === "connected",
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
  }).pipe(Atom.withLabel(`mobile-usage:window:${windowKey}`)),
);

/** Every environment usage can come from, without asking any of them for usage. */
const usageEnvironmentsAtom = Atom.make((get): readonly EnvironmentUsageStatus[] =>
  [...get(environmentPresentations.presentationsAtom)].map(([environmentId, presentation]) => ({
    environmentId,
    label: presentation.entry.target.label,
    isPending: false,
    isConnected: presentation.connection.phase === "connected",
    canReadDiagnostics: false,
    accessRequests: [],
    error: null,
    summary: null,
  })),
).pipe(Atom.withLabel("mobile-usage:environments"));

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
}).pipe(Atom.withLabel("mobile-usage:access-pending"));

const EMPTY_MERGED_USAGE = mergeUsage([], USAGE_CONTRACT_VERSION);

export interface UsageView {
  readonly merged: MergedUsage;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly shown: UsageDisplaySnapshot<EnvironmentUsageStatus> | null;
  readonly isPending: boolean;
  readonly isPartial: boolean;
  readonly refresh: (input?: UsageSummaryInput) => Promise<void>;
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  /** Off, it lists the environments without loading their usage. */
  enabled = true,
): UsageView {
  const windowKey = useMemo(
    () =>
      JSON.stringify({
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        timeZone: input.timeZone,
        resolution: input.resolution,
        sinceTime: input.sinceTime,
        untilTime: input.untilTime,
      }),
    [
      input.sinceDay,
      input.untilDay,
      input.timeZone,
      input.resolution,
      input.sinceTime,
      input.untilTime,
    ],
  );
  const messages = useMessages();
  // Reads each environment's config, which every provider check rewrites; a retained, hidden
  // Usage tab holds its last value until shown.
  const markedEnvironments = useAtomValueWhileVisible(
    enabled ? usageByWindowAtom(windowKey) : usageEnvironmentsAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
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

  const refresh = useCallback(
    (nextInput?: UsageSummaryInput) =>
      refreshUsage({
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
      }),
    [selectedEnvironments, windowKey],
  );

  const merged = useMemo(() => {
    if (!enabled) return EMPTY_MERGED_USAGE;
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
  }, [enabled, selectedEnvironments]);

  const [retained, setRetained] = useState<RetainedUsageSnapshot<EnvironmentUsageStatus> | null>(
    null,
  );
  const retention = enabled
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

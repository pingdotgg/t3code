import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthDiagnosticsReadScope,
  resolveProviderInstanceEnabled,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
  type UsageBucket,
  type UsageAccessRequest,
  type UsageSummary,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  makeTurnEndRefresh,
  refreshUsage,
  resolveThreadCost,
  threadCostActivityForActiveThreads,
  threadUsageSummaryInput,
  type ThreadCost,
  usageSummaryInput,
} from "@t3tools/client-runtime/state/usage";
import {
  resolveUsageAccess,
  unansweredUsageAccessRequests,
} from "@t3tools/client-runtime/state/usage-access";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { useState } from "react";

import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";
import { environmentThreadDetails, environmentThreadShells } from "./threads";
import { m } from "../i18n/messages";

export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned: boolean;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  /** Agents still waiting for a usage access answer that this session may save. */
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly isConnected: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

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
        },
        m,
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
        error:
          result._tag === "Failure" ? m(msg("This environment could not report usage.")) : null,
        summary,
      });
    }
    return statuses;
  }).pipe(Atom.withLabel(`web-usage:window:${windowKey}`)),
);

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

export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

const NO_HIDDEN_PROVIDERS: ReadonlySet<UsageProviderKind> = new Set();

function sameSet<T>(a: ReadonlySet<T> | null, b: ReadonlySet<T> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function withoutProviders(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly EnvironmentUsageStatus[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

function deriveSelection(
  environments: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
) {
  const selectedEnvironments =
    selectedEnvironmentIds === null
      ? environments
      : environments.filter((environment) => selectedEnvironmentIds.has(environment.environmentId));
  return {
    environments,
    selectedEnvironmentIds,
    hiddenProviders,
    selectedEnvironments,
    merged: mergeAnsweredUsage(withoutProviders(selectedEnvironments, hiddenProviders)),
  };
}

export function useUsage(
  input: UsageSummaryInput,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = NO_HIDDEN_PROVIDERS,
): UsageView {
  const windowKey = JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
  });
  const atom = usageByWindowAtom(windowKey);
  const environments = useAtomValue(atom);
  // Identity-based render sync needs a derivation retained by inputs across renders.
  const [derived, setDerived] = useState(() =>
    deriveSelection(environments, selectedEnvironmentIds, hiddenProviders),
  );
  let current = derived;
  if (
    derived.environments !== environments ||
    !sameSet(derived.selectedEnvironmentIds, selectedEnvironmentIds) ||
    !sameSet(derived.hiddenProviders, hiddenProviders)
  ) {
    current = deriveSelection(environments, selectedEnvironmentIds, hiddenProviders);
    setDerived(current);
  }
  const { selectedEnvironments, merged } = current;

  const refresh = (nextInput?: UsageSummaryInput) =>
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
    });

  const answeredCount = selectedEnvironments.filter(
    (environment) => environment.summary !== null,
  ).length;
  const stillReporting = selectedEnvironments.filter(
    (environment) => environment.summary === null && environment.error === null,
  ).length;
  const isPending = answeredCount === 0 && stillReporting > 0;

  const [lastAnswered, setLastAnswered] = useState<
    | (NonNullable<UsageView["shown"]> & {
        readonly selection: typeof selectedEnvironmentIds;
        readonly hidden: typeof hiddenProviders;
      })
    | null
  >(null);
  if (
    answeredCount > 0 &&
    (lastAnswered?.merged !== merged ||
      lastAnswered.window !== input ||
      !sameSet(lastAnswered.selection, selectedEnvironmentIds) ||
      !sameSet(lastAnswered.hidden, hiddenProviders))
  ) {
    setLastAnswered({
      window: input,
      merged,
      environments: selectedEnvironments,
      selection: selectedEnvironmentIds,
      hidden: hiddenProviders,
    });
  }
  const kept =
    lastAnswered !== null &&
    sameSet(lastAnswered.selection, selectedEnvironmentIds) &&
    sameSet(lastAnswered.hidden, hiddenProviders)
      ? lastAnswered
      : null;
  const fresh = { window: input, merged, environments: selectedEnvironments };
  const shown = isPending ? kept : fresh;

  return {
    merged,
    environments,
    selectedEnvironments,
    isPending,
    shown,
    isPartial: answeredCount > 0 && stillReporting > 0,
    refresh,
  };
}

const threadCostAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  const { environmentId, threadId } = ref;
  const shouldRefresh = makeTurnEndRefresh();
  let activeThreadIds: ReadonlyArray<ThreadId> = [];
  // Stays on screen while a changed query, such as a new day's, is still being read.
  let answered: ThreadCost | null = null;
  let lastQuery: unknown = null;
  let nonProvisional = false;
  let retriedEmpty = false;
  let lastAccessKey: string | null = null;
  let awaitingAccessChange = false;
  return Atom.make((get): ThreadCost | null => {
    const session = get(environmentSession.sessionStateAtom(environmentId));
    if (session.waiting) return null;
    if (!sessionHasScope(session, AuthDiagnosticsReadScope)) {
      return { status: "unavailable", reason: "noAccess" };
    }
    const projection = get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
    if (projection === undefined) return null;
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (presentation?.connection.phase !== "connected") return null;
    const connection = AsyncResult.getOrElse(
      get(environmentConnectionAtom(connectionAtomRuntime, environmentId)),
      () => null,
    );
    if (connection === null || connection[0].phase !== "connected") return null;
    const input = threadUsageSummaryInput({
      threadId,
      createdAt: projection.thread.createdAt,
      capabilities: presentation.serverConfig?.environment.capabilities,
    });
    if (input === null) return { status: "unavailable", reason: "unsupportedServer" };
    const query = serverEnvironment.usageSummary({
      environmentId,
      // Thread cost is unfiltered and bypasses stale scan reuse so turn-end reads see new records.
      input: { ...input, maxStaleMs: 0 },
    });
    if (query !== lastQuery) {
      lastQuery = query;
      nonProvisional = false;
      retriedEmpty = false;
    }
    const result = get(query);
    const summary = AsyncResult.getOrElse(result, () => null);
    if (result.waiting && summary !== null) nonProvisional = true;
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    if (settings !== null) {
      const accessKey = JSON.stringify(
        Object.entries(settings.providerInstances)
          .map(([id, instance]) => [
            id,
            resolveProviderInstanceEnabled(instance),
            instance.usageAccess ?? null,
          ])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      );
      if (lastAccessKey === null) {
        lastAccessKey = accessKey;
      } else if (accessKey !== lastAccessKey) {
        lastAccessKey = accessKey;
        answered = null;
        awaitingAccessChange = true;
        if (!result.waiting) get.refresh(query);
        return null;
      }
    }
    if (AsyncResult.isSuccess(result) && summary !== null) {
      activeThreadIds = summary.threadScope?.activeThreadIds ?? [];
    }
    const activity = threadCostActivityForActiveThreads(
      projection,
      activeThreadIds,
      (activeThreadId) =>
        get(
          environmentThreadShells.quietThreadShellAtom({
            environmentId,
            threadId: activeThreadId,
          }),
        )?.latestRun ?? null,
    );
    const refreshed = shouldRefresh(activity, result.waiting);
    if (refreshed) get.refresh(query);
    if (awaitingAccessChange) {
      if (result.waiting) return null;
      awaitingAccessChange = false;
    }
    if (AsyncResult.isFailure(result) && !AsyncResult.isInterrupted(result)) {
      answered = { status: "unavailable", reason: "readFailed" };
      return answered;
    }
    if (summary === null) return answered;
    // Persisted summaries have no refreshing sources; keep them hidden until a live read answers.
    if (
      answered === null &&
      result.waiting &&
      !summary.sources.some((source) => source.refreshing === true)
    ) {
      return null;
    }
    const merged = mergeUsage([{ environmentId, label: "", summary }], USAGE_CONTRACT_VERSION);
    const resolved =
      merged.contractMismatches.length === 0
        ? resolveThreadCost(merged, summary.threadScope, summary.sources)
        : ({ status: "unavailable", reason: "readFailed" } as const);
    if (resolved.status === "unavailable" && resolved.reason === "noUsage") {
      if (result.waiting) return answered;
      if (!refreshed && !nonProvisional && !retriedEmpty) {
        retriedEmpty = true;
        get.refresh(query);
        return answered;
      }
    }
    answered = resolved;
    return answered;
  }).pipe(Atom.withLabel(`web-usage:thread-cost:${key}`));
});

/**
 * One thread's cost and coverage. Null while the session, projection, or first usage read loads.
 */
export function useThreadCost(ref: ScopedThreadRef): ThreadCost | null {
  return useAtomValue(threadCostAtom(threadKey(ref)));
}

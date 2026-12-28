import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  UsageProviderKind,
  type UsageModelFilter,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import {
  type AtomCommandResult,
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

/** The Usage tab asks each environment with that environment's configured model filter. */
export function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

export function withoutUsageProviders<E extends { readonly summary: UsageSummary | null }>(
  environments: readonly E[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly E[] {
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

export function toggleUsageProvider(
  hidden: ReadonlySet<UsageProviderKind>,
  provider: UsageProviderKind | null,
) {
  if (provider === null) return new Set(hidden.size === 0 ? UsageProviderKind.literals : []);
  const next = new Set(hidden);
  if (next.has(provider)) next.delete(provider);
  else next.add(provider);
  return next;
}

/** The server's reason a reset credit could not be used, or a generic line when it gave none. */
export function resetCreditFailureText(
  result: { readonly cause: Cause.Cause<unknown> },
  resolve: M = mSource,
): string {
  // Squashing an interrupt-only cause invents Effect's own "All fibers interrupted" text.
  const failed = Cause.hasFails(result.cause) || Cause.hasDies(result.cause);
  return (
    (failed ? errorDisplayMessage(squashAtomCommandFailure(result), resolve) : null) ??
    resolve(msg("Could not use the reset credit."))
  );
}

/** One key per environment selection; JSON keeps an id containing a comma whole. */
export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  const sorted = [...environmentIds].sort();
  return sorted.length === 0 ? "" : JSON.stringify(sorted);
}

function parseEnvironmentIdsKey(key: string): EnvironmentId[] {
  return key === "" ? [] : (JSON.parse(key) as string[]).map((id) => EnvironmentId.make(id));
}

const LIMITS_REFRESH_COOLDOWN_MS = 5 * 60_000;

interface LimitsRefreshState {
  readonly refreshAfter: Map<string, number>;
  readonly inFlight: Map<string, { readonly done: Promise<unknown>; readonly automatic: boolean }>;
  readonly latestAttempt: Map<EnvironmentId, number>;
}

function createLimitsRefreshState(): LimitsRefreshState {
  return {
    refreshAfter: new Map(),
    inFlight: new Map(),
    latestAttempt: new Map(),
  };
}

const defaultLimitsRefreshState = createLimitsRefreshState();
const limitsRefreshStateByRegistry = new WeakMap<AtomRegistry.AtomRegistry, LimitsRefreshState>();

function getLimitsRefreshState(registry?: AtomRegistry.AtomRegistry): LimitsRefreshState {
  if (registry === undefined) return defaultLimitsRefreshState;
  let state = limitsRefreshStateByRegistry.get(registry);
  if (state === undefined) {
    state = createLimitsRefreshState();
    limitsRefreshStateByRegistry.set(registry, state);
  }
  return state;
}

function isFailedAtomCommandResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    (value as { readonly _tag: unknown })._tag === "Failure"
  );
}

async function runThrottledLimitsRefresh<A>(
  state: LimitsRefreshState,
  key: string,
  refresh: () => Promise<A>,
  automatic: boolean,
  parentKey?: string,
): Promise<A | undefined> {
  const pending = state.inFlight.get(key);
  if (pending !== undefined && (automatic || !pending.automatic)) {
    return automatic ? undefined : ((await pending.done) as A);
  }
  if (automatic && parentKey !== undefined && state.inFlight.has(parentKey)) {
    return undefined;
  }
  // oxlint-disable-next-line effecttsgo/global-date -- plain async function that throttles automatic refreshes against a wall-clock cooldown
  const now = Date.now();
  const refreshAfter = state.refreshAfter.get(key) ?? 0;
  const parentRefreshAfter = parentKey === undefined ? 0 : (state.refreshAfter.get(parentKey) ?? 0);
  if (automatic && now < Math.max(refreshAfter, parentRefreshAfter)) return undefined;
  // A manual refresh starts immediately rather than queuing behind an in-flight automatic one.
  const entry = {
    done: refresh(),
    automatic,
  };
  state.inFlight.set(key, entry);
  try {
    const result = await entry.done;
    if (!isFailedAtomCommandResult(result)) {
      // oxlint-disable-next-line effecttsgo/global-date -- plain async function that stamps the next allowed automatic refresh
      state.refreshAfter.set(key, Date.now() + LIMITS_REFRESH_COOLDOWN_MS);
    }
    return result;
  } finally {
    if (state.inFlight.get(key) === entry) state.inFlight.delete(key);
  }
}

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
  automatic = false,
  registry?: AtomRegistry.AtomRegistry,
): Promise<A | undefined> {
  return runThrottledLimitsRefresh(
    getLimitsRefreshState(registry),
    environmentId,
    refresh,
    automatic,
  );
}

export interface UsageLimitsRefreshPresentations {
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<EnvironmentPresentation, "connection"> | null>;
}

export interface RefreshEnvironmentLimitsOptions {
  readonly automatic?: boolean;
  readonly instanceId?: ProviderInstanceId;
}

export interface UsageLimitsRefreshAtomsOptions {
  readonly server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "refreshProviders">;
  readonly presentations?: UsageLimitsRefreshPresentations;
  readonly labelPrefix?: string;
}

function sameEnvironmentIdList(
  left: readonly EnvironmentId[],
  right: readonly EnvironmentId[],
): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

async function runEnvironmentLimitsRefresh({
  registry,
  server,
  presentations,
  environmentId,
  options,
  onSettled,
}: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "refreshProviders">;
  readonly presentations?: UsageLimitsRefreshPresentations;
  readonly environmentId: EnvironmentId;
  readonly options?: RefreshEnvironmentLimitsOptions;
  readonly onSettled?: (result: AtomCommandResult<unknown, unknown>, isLatest: boolean) => void;
}): Promise<AtomCommandResult<unknown, unknown> | undefined> {
  if (
    presentations !== undefined &&
    registry.get(presentations.presentationAtom(environmentId))?.connection.phase !== "connected"
  ) {
    return undefined;
  }
  const automatic = options?.automatic === true;
  const instanceId = options?.instanceId;
  const state = getLimitsRefreshState(registry);
  const key =
    instanceId === undefined ? environmentId : JSON.stringify([environmentId, instanceId]);
  const parentKey = instanceId === undefined ? undefined : environmentId;
  return runThrottledLimitsRefresh(
    state,
    key,
    async () => {
      const attempt =
        instanceId === undefined ? (state.latestAttempt.get(environmentId) ?? 0) + 1 : undefined;
      if (attempt !== undefined) {
        state.latestAttempt.set(environmentId, attempt);
      }
      const result = await runAtomCommand(
        registry,
        server.refreshProviders,
        {
          environmentId,
          input: {
            limitsOnly: true,
            fresh: !automatic,
            nonBlocking: true,
            omitProviders: true,
            ...(instanceId === undefined ? {} : { instanceId }),
          },
        },
        { reportFailure: false },
      );
      if (attempt !== undefined && onSettled !== undefined) {
        onSettled(result, state.latestAttempt.get(environmentId) === attempt);
      }
      return result;
    },
    automatic,
    parentKey,
  );
}

/**
 * Shared non-blocking, cooldown-throttled usage-limits refresh controller and failure-tracking
 * atoms for Limits pages, `/usage-limits` panels, and thread details across all clients.
 */
export function createUsageLimitsRefreshAtoms(options: UsageLimitsRefreshAtomsOptions) {
  const { server, presentations } = options;
  const prefix = options.labelPrefix ?? "usage";

  // Not kept alive: the limits view mounts it, and leaving the view forgets old failures.
  // With `nonBlocking: true`, this tracks RPC/transport dispatch failures; server-side provider
  // probe failures surface per account via `usageLimits.lastRefreshFailedAt`.
  const limitsRefreshFailedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(false).pipe(Atom.withLabel(`${prefix}:limits-refresh-failed:${environmentId}`)),
  );

  const refreshEnvironmentLimits = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    refreshOptions?: RefreshEnvironmentLimitsOptions,
  ) =>
    runEnvironmentLimitsRefresh({
      registry,
      server,
      ...(presentations === undefined ? {} : { presentations }),
      environmentId,
      ...(refreshOptions === undefined ? {} : { options: refreshOptions }),
      onSettled: (result, isLatest) => {
        if (isLatest) {
          registry.set(limitsRefreshFailedAtom(environmentId), result._tag === "Failure");
        }
      },
    });

  const refreshEnvironmentsLimits = async (
    registry: AtomRegistry.AtomRegistry,
    environmentIds: Iterable<EnvironmentId>,
    refreshOptions?: RefreshEnvironmentLimitsOptions,
  ): Promise<void> => {
    await Promise.all(
      [...environmentIds].map((environmentId) =>
        refreshEnvironmentLimits(registry, environmentId, refreshOptions),
      ),
    );
  };

  const refreshProviderInstanceLimitsForServer = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    instanceId: ProviderInstanceId,
    refreshOptions?: { readonly automatic?: boolean },
  ) =>
    refreshEnvironmentLimits(registry, environmentId, {
      ...(refreshOptions === undefined ? {} : refreshOptions),
      instanceId,
    });

  const limitsAutoRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      void refreshEnvironmentLimits(get.registry, environmentId, { automatic: true });
    }).pipe(Atom.withLabel(`${prefix}:limits-auto-refresh:${environmentId}`)),
  );

  /** Keyed by `environmentIdsKey` (JSON) so equal selections share one atom. */
  const limitsAutoRefreshSetAtom = Atom.family((environmentIds: string) =>
    Atom.make((get) => {
      for (const environmentId of parseEnvironmentIdsKey(environmentIds)) {
        get(limitsAutoRefreshAtom(environmentId));
      }
    }).pipe(Atom.withLabel(`${prefix}:limits-auto-refresh-set:${environmentIds}`)),
  );

  const limitsRefreshFailuresAtom = Atom.family((environmentIds: string) =>
    Atom.make((get) =>
      parseEnvironmentIdsKey(environmentIds).filter((environmentId) =>
        get(limitsRefreshFailedAtom(environmentId)),
      ),
    ).pipe(
      Atom.withEquality(sameEnvironmentIdList),
      Atom.withLabel(`${prefix}:limits-refresh-failures:${environmentIds}`),
    ),
  );

  return {
    limitsRefreshFailedAtom,
    limitsAutoRefreshAtom,
    limitsAutoRefreshSetAtom,
    limitsRefreshFailuresAtom,
    refreshEnvironmentLimits,
    refreshEnvironmentsLimits,
    refreshProviderInstanceLimits: refreshProviderInstanceLimitsForServer,
  };
}

/** Non-blocking, cooldown-throttled usage-limits refresh for one provider instance. */
export function refreshProviderInstanceLimits({
  registry,
  server,
  presentations,
  environmentId,
  instanceId,
  automatic = false,
}: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "refreshProviders">;
  readonly presentations?: UsageLimitsRefreshPresentations;
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly automatic?: boolean;
}) {
  return runEnvironmentLimitsRefresh({
    registry,
    server,
    ...(presentations === undefined ? {} : { presentations }),
    environmentId,
    options: { automatic, instanceId },
  });
}

function usagePricingChanged(previous: UsagePricing | undefined, next: UsagePricing): boolean {
  return (
    previous !== undefined &&
    (previous.fetchedAt !== next.fetchedAt || previous.knownModels !== next.knownModels)
  );
}

/**
 * Rescans the window in each environment immediately while refreshing pricing rates in the
 * background. If updated rates arrive with different pricing metadata, triggers one quiet
 * refresh so costs re-price without blocking the initial rescan.
 */
export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "holdUsageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: UsageLimitsRefreshPresentations;
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map(async (environmentId) => {
      const target = {
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      };
      const query = server.usageSummary(target);
      const presentation = presentations.presentationAtom(environmentId);
      let holdReleased = false;
      let settledPricing: UsagePricing | undefined;
      let ratesPricing: UsagePricing | undefined;
      let repriced = false;
      const repriceIfNeeded = () => {
        if (
          repriced ||
          !holdReleased ||
          settledPricing === undefined ||
          ratesPricing === undefined
        ) {
          return;
        }
        if (!usagePricingChanged(settledPricing, ratesPricing)) return;
        repriced = true;
        try {
          if (registry.get(presentation)?.connection.phase === "connected") {
            registry.refresh(query);
          }
        } catch {
          // Registry may be disposed before background rate refresh settles.
        }
      };

      await server.holdUsageSummary(registry, target, async (ready) => {
        const controller = new AbortController();
        const abortWhenDisconnected = () => {
          if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
        };
        const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
        abortWhenDisconnected();
        try {
          const forced = !controller.signal.aborted;
          if (!forced) {
            ready(false);
            return;
          }
          void runAtomCommand(
            registry,
            server.refreshUsageRates,
            { environmentId, input: {} },
            { reportFailure: false, signal: controller.signal },
          ).then(
            (ratesResult) => {
              if (ratesResult._tag !== "Success" || controller.signal.aborted) return;
              ratesPricing = ratesResult.value;
              repriceIfNeeded();
            },
            () => undefined,
          );
          // Start the forced summary read immediately without waiting on remote rate fetches.
          registry.refresh(query);
          ready(true);
          const summaryResult = await executeAtomQuery(registry, query, {
            reportFailure: false,
            signal: controller.signal,
          });
          if (summaryResult._tag === "Success") {
            settledPricing = summaryResult.value.pricing;
          }
        } finally {
          unsubscribe();
        }
      });
      holdReleased = true;
      repriceIfNeeded();
    }),
  );
}

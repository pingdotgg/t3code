import type { MarkedText } from "../errors/translatable.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import {
  resolveEnvironmentMachineKind,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { nextPendingWindowResetMs } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import {
  connectionCatalogDisplayUrl,
  presentConnectionState,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
  type EnvironmentServerConfig,
} from "../connection/presentation.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { hasRelayRoute } from "../connection/routes.ts";

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  const leftIter = left.entries();
  const rightIter = right.entries();
  for (let index = 0; index < left.size; index += 1) {
    const leftEntry = leftIter.next().value!;
    const rightEntry = rightIter.next().value!;
    if (leftEntry[0] !== rightEntry[0] || leftEntry[1] !== rightEntry[1]) {
      return false;
    }
  }
  return true;
}

/** Places pinned environments ahead of unpinned ones while keeping each group's relative order. */
export function orderPinnedEnvironmentsFirst<T>(
  items: ReadonlyArray<T>,
  isPinned: (item: T) => boolean,
): ReadonlyArray<T> {
  let sawUnpinned = false;
  let needsReorder = false;
  for (const item of items) {
    if (isPinned(item)) {
      if (sawUnpinned) {
        needsReorder = true;
        break;
      }
    } else {
      sawUnpinned = true;
    }
  }
  if (!needsReorder) {
    return items;
  }
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    if (isPinned(item)) pinned.push(item);
    else rest.push(item);
  }
  return [...pinned, ...rest];
}

function orderedCatalogEntries(
  entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
): ReadonlyArray<readonly [EnvironmentId, ConnectionCatalogEntry]> {
  return orderPinnedEnvironmentsFirst([...entries.entries()], ([, entry]) => entry.pinned === true);
}

function sameConnection(
  left: EnvironmentConnectionPresentation,
  right: EnvironmentConnectionPresentation,
): boolean {
  return (
    left.phase === right.phase &&
    left.error === right.error &&
    left.traceId === right.traceId &&
    left.signInMissing === right.signInMissing
  );
}

function sameRouteIds(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((routeId, index) => right[index] === routeId);
}

export type PresentationServerConfig = Omit<ServerConfig, "hostPressure">;

function sameShallowObject(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): boolean {
  const nextKeys = Object.keys(next);
  if (nextKeys.length !== Object.keys(previous).length) return false;
  return nextKeys.every(
    (key) => Object.hasOwn(previous, key) && Object.is(previous[key], next[key]),
  );
}

/** Strips live-only `hostPressure` while keeping the prior reference when nothing else changed. */
export function stripPresentationHostPressure(
  config: ServerConfig | null,
  previous: PresentationServerConfig | null = null,
): PresentationServerConfig | null {
  if (config === null) return null;
  let next: PresentationServerConfig;
  if (Object.hasOwn(config, "hostPressure")) {
    const { hostPressure: _hostPressure, ...rest } = config;
    next = rest;
  } else {
    next = config;
  }
  return previous !== null && sameShallowObject(previous, next) ? previous : next;
}

function sameObjectIgnoringCheckedAt(previous: object, next: object): boolean {
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  if (keys.length !== Object.keys(before).length) return false;
  return keys.every((key) =>
    key === "checkedAt"
      ? Object.hasOwn(before, key)
      : Object.hasOwn(before, key) && Object.is(before[key], after[key]),
  );
}

// Cap how far held `checkedAt` can lag behind server verifications so an idle account that
// later goes offline past `resetsAt` never overstates its stale-age notice by hours.
const MAX_IGNORED_CHECKED_AT_DRIFT_MS = 15 * 60_000;

function sameUsageLimitsIgnoringCheckedAt(
  previous: ServerProviderUsageLimits,
  next: ServerProviderUsageLimits,
): boolean {
  if (previous === next) return true;
  if (!sameObjectIgnoringCheckedAt(previous, next)) return false;
  if (nextPendingWindowResetMs(previous) !== nextPendingWindowResetMs(next)) return false;
  const previousCheckedAtMs = Date.parse(previous.checkedAt);
  const nextCheckedAtMs = Date.parse(next.checkedAt);
  if (
    Number.isFinite(previousCheckedAtMs) &&
    Number.isFinite(nextCheckedAtMs) &&
    nextCheckedAtMs - previousCheckedAtMs >= MAX_IGNORED_CHECKED_AT_DRIFT_MS
  ) {
    return false;
  }
  return true;
}

function sameProviderIgnoringCheckedAt(previous: ServerProvider, next: ServerProvider): boolean {
  if (previous === next) return true;
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  if (keys.length !== Object.keys(before).length) return false;
  return keys.every((key) => {
    if (key === "checkedAt") return Object.hasOwn(before, key);
    if (!Object.hasOwn(before, key)) return false;
    const left = before[key];
    const right = after[key];
    if (Object.is(left, right)) return true;
    if (
      key === "usageLimits" &&
      previous.usageLimits !== undefined &&
      next.usageLimits !== undefined
    ) {
      return sameUsageLimitsIgnoringCheckedAt(previous.usageLimits, next.usageLimits);
    }
    if (
      key === "versionAdvisory" &&
      typeof left === "object" &&
      typeof right === "object" &&
      left !== null &&
      right !== null
    ) {
      return sameObjectIgnoringCheckedAt(left, right);
    }
    return false;
  });
}

function sameUsageLimitSourceAccountIgnoringCheckedAt(
  previous: UsageLimitSourceAccount,
  next: UsageLimitSourceAccount,
): boolean {
  if (previous === next) return true;
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  if (keys.length !== Object.keys(before).length) return false;
  return keys.every((key) => {
    if (!Object.hasOwn(before, key)) return false;
    if (key === "usageLimits") {
      return sameUsageLimitsIgnoringCheckedAt(previous.usageLimits, next.usageLimits);
    }
    return Object.is(before[key], after[key]);
  });
}

function sameUsageLimitSourceIgnoringCheckedAt(
  previous: UsageLimitSourceSnapshot,
  next: UsageLimitSourceSnapshot,
): boolean {
  if (previous === next) return true;
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  if (keys.length !== Object.keys(before).length) return false;
  return keys.every((key) => {
    if (key === "checkedAt") return Object.hasOwn(before, key);
    if (!Object.hasOwn(before, key)) return false;
    if (key === "accounts") {
      return (
        previous.accounts.length === next.accounts.length &&
        next.accounts.every((account, index) =>
          sameUsageLimitSourceAccountIgnoringCheckedAt(previous.accounts[index]!, account),
        )
      );
    }
    return Object.is(before[key], after[key]);
  });
}

/** Ignores checkedAt; requires config projection to preserve unchanged nested references. */
export function reuseProvidersIgnoringCheckedAt<T extends ServerProvider>(
  previous: ReadonlyArray<T> | null,
  next: ReadonlyArray<T>,
): ReadonlyArray<T> {
  if (previous === null) return next;
  const previousById = new Map(previous.map((provider) => [provider.instanceId, provider]));
  let same = previous.length === next.length;
  const merged = next.map((provider, index) => {
    const before = previousById.get(provider.instanceId);
    const kept =
      before !== undefined && sameProviderIgnoringCheckedAt(before, provider) ? before : provider;
    if (kept !== previous[index]) same = false;
    return kept;
  });
  return same ? previous : merged;
}

/** Ignores checkedAt; requires config projection to preserve unchanged nested references. */
export function reuseUsageLimitSourcesIgnoringCheckedAt(
  previous: UsageLimitSourceSnapshots | undefined,
  next: UsageLimitSourceSnapshots | undefined,
): UsageLimitSourceSnapshots | undefined {
  if (previous === next || previous === undefined || next === undefined) return next;
  if (previous.length !== next.length) return next;
  let same = true;
  const merged = next.map((source, index) => {
    const prior = previous[index]!;
    const kept =
      prior.id === source.id && sameUsageLimitSourceIgnoringCheckedAt(prior, source)
        ? prior
        : source;
    if (kept !== prior) same = false;
    return kept;
  });
  return same ? previous : merged;
}

function withoutProviders(
  config: ServerConfig | null,
  previous: EnvironmentServerConfig | null,
): EnvironmentServerConfig | null {
  if (config === null) {
    return null;
  }
  const { providers: _providers, ...next } = config;
  if (previous === null) {
    return next;
  }
  const keys = Object.keys(next) as Array<keyof EnvironmentServerConfig>;
  return keys.length === Object.keys(previous).length &&
    keys.every((key) => key in previous && previous[key] === next[key])
    ? previous
    : next;
}

export interface EnvironmentPresentationWithProviders extends Omit<
  EnvironmentPresentation,
  "serverConfig"
> {
  readonly serverConfig: ServerConfig | null;
}

export function createEnvironmentPresentationAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const presentationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const entry = get(input.catalogValueAtom).entries.get(environmentId);
      if (entry === undefined) {
        return null;
      }
      const state = AsyncResult.getOrElse(
        get(input.stateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      const previous = Option.getOrNull(get.self<EnvironmentPresentation | null>());
      // The supervisor never publishes this placeholder; an enabled one starts out connecting.
      const connection: EnvironmentConnectionPresentation =
        entry.unsupportedReason !== undefined
          ? { phase: "unsupported", error: entry.unsupportedReason, traceId: null }
          : state === AVAILABLE_CONNECTION_STATE && entry.enabled
            ? { phase: "connecting", error: null, traceId: null }
            : presentConnectionState(state);
      const next = {
        entry,
        connection:
          previous !== null && sameConnection(previous.connection, connection)
            ? previous.connection
            : connection,
        serverConfig: withoutProviders(
          get(input.serverConfigValueAtom(environmentId)),
          previous?.serverConfig ?? null,
        ),
        refusedRouteIds:
          previous !== null && sameRouteIds(previous.refusedRouteIds, state.refusedRouteIds)
            ? previous.refusedRouteIds
            : state.refusedRouteIds,
      } satisfies EnvironmentPresentation;
      return previous !== null &&
        previous.entry === next.entry &&
        previous.connection === next.connection &&
        previous.serverConfig === next.serverConfig &&
        previous.refusedRouteIds === next.refusedRouteIds
        ? previous
        : next;
    }).pipe(Atom.withLabel(`environment-presentation:${environmentId}`)),
  );

  const connectionPhaseAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(presentationAtom(environmentId))?.connection.phase),
  );

  const connectionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(presentationAtom(environmentId))?.connection ?? null),
  );

  let previous: ReadonlyMap<EnvironmentId, EnvironmentPresentation> = new Map();
  const presentationsAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, EnvironmentPresentation>();
    for (const [environmentId] of orderedCatalogEntries(get(input.catalogValueAtom).entries)) {
      const presentation = get(presentationAtom(environmentId));
      if (presentation !== null) {
        next.set(environmentId, presentation);
      }
    }
    if (mapsEqual(previous, next)) {
      return previous;
    }
    previous = next;
    return previous;
  }).pipe(Atom.withLabel("environment-presentations"));

  // Enabled environments only, like the full server-configs map, but without providers, so
  // capability checks on every sidebar row and markdown link skip provider status pushes.
  const serverConfigsAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, EnvironmentServerConfig>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const serverConfig = get(presentationAtom(environmentId))?.serverConfig;
      if (serverConfig != null) {
        next.set(environmentId, serverConfig);
      }
    }
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentServerConfig>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("environment-server-configs-without-providers"));

  const providersByEnvironmentAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const providers = get(input.serverConfigValueAtom(environmentId))?.providers;
      if (providers !== undefined) {
        next.set(environmentId, providers);
      }
    }
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("environment-providers"));

  // Enabled environments only, like serverConfigsAtom: a disabled connection keeps its cached
  // config, and its accounts would otherwise count in usage limits. Usage limits ride on provider
  // statuses, so these surfaces rebuild on every push by design.
  const presentationsWithProvidersAtom = Atom.make((get) => {
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>>(),
    );
    const next = new Map<EnvironmentId, EnvironmentPresentationWithProviders>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const presentation = get(presentationAtom(environmentId));
      if (presentation === null) continue;
      const serverConfig = get(input.serverConfigValueAtom(environmentId));
      const prior = previous?.get(environmentId);
      next.set(
        environmentId,
        prior !== undefined &&
          prior.entry === presentation.entry &&
          prior.connection === presentation.connection &&
          prior.refusedRouteIds === presentation.refusedRouteIds &&
          prior.serverConfig === serverConfig
          ? prior
          : { ...presentation, serverConfig },
      );
    }
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("environment-presentations-with-providers"));

  const presentationsWithProvidersIgnoringCheckedAtAtom = Atom.make((get) => {
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>>(),
    );
    const next = new Map<EnvironmentId, EnvironmentPresentationWithProviders>();
    for (const [environmentId, presentation] of get(presentationsWithProvidersAtom)) {
      const prior = previous?.get(environmentId);
      const serverConfig = presentation.serverConfig;
      const priorConfig = prior?.serverConfig ?? null;
      if (serverConfig === null) {
        next.set(
          environmentId,
          prior !== undefined &&
            prior.entry === presentation.entry &&
            prior.connection === presentation.connection &&
            prior.refusedRouteIds === presentation.refusedRouteIds &&
            priorConfig === null
            ? prior
            : presentation,
        );
        continue;
      }
      const providers = reuseProvidersIgnoringCheckedAt(
        priorConfig?.providers ?? null,
        serverConfig.providers,
      );
      const usageLimitSources = reuseUsageLimitSourcesIgnoringCheckedAt(
        priorConfig?.usageLimitSources,
        serverConfig.usageLimitSources,
      );
      const mergedConfig =
        providers === serverConfig.providers && usageLimitSources === serverConfig.usageLimitSources
          ? serverConfig
          : {
              ...serverConfig,
              providers,
              ...(usageLimitSources === undefined ? {} : { usageLimitSources }),
            };
      const stabilizedConfig =
        priorConfig !== null && sameShallowObject(priorConfig, mergedConfig)
          ? priorConfig
          : mergedConfig;
      next.set(
        environmentId,
        prior !== undefined &&
          prior.entry === presentation.entry &&
          prior.connection === presentation.connection &&
          prior.refusedRouteIds === presentation.refusedRouteIds &&
          priorConfig === stabilizedConfig
          ? prior
          : { ...presentation, serverConfig: stabilizedConfig },
      );
    }
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("environment-presentations-with-providers-ignoring-checked-at"));

  return {
    presentationAtom,
    connectionAtom,
    connectionPhaseAtom,
    presentationsAtom,
    serverConfigsAtom,
    providersByEnvironmentAtom,
    presentationsWithProvidersAtom,
    presentationsWithProvidersIgnoringCheckedAtAtom,
  };
}

export interface EnvironmentConnectionSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly displayUrl: string;
  readonly isRelayManaged: boolean;
  readonly isEnabled: boolean;
  readonly isPinned: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  /** `connectionError` as marked text; display sites resolve it with `resolveMarkedText`. */
  readonly i18nConnectionError?: MarkedText;
  readonly connectionErrorTraceId: string | null;
  /**
   * A machine that is often offline (`alwaysOn: false`) does not answer. That is its normal
   * state, so a workspace does not wait for it or report it.
   */
  readonly isExpectedOffline?: boolean;
  readonly awaitingApproval?: true;
}

export function projectEnvironmentConnectionSummary(
  environmentId: EnvironmentId,
  environment: EnvironmentPresentation,
): EnvironmentConnectionSummary {
  return {
    environmentId,
    environmentLabel: environment.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(environment.entry) ?? "",
    isRelayManaged: hasRelayRoute(environment.entry),
    isEnabled: environment.entry.enabled,
    isPinned: environment.entry.pinned === true,
    connectionState: environment.connection.phase,
    connectionError: environment.connection.error,
    ...(environment.connection.i18nError === undefined
      ? {}
      : { i18nConnectionError: environment.connection.i18nError }),
    connectionErrorTraceId: environment.connection.traceId,
    isExpectedOffline: isExpectedOffline(environment),
    ...(environment.connection.awaitingApproval ? { awaitingApproval: true } : {}),
  };
}

export function isExpectedOffline(
  environment: Pick<EnvironmentPresentation, "connection" | "serverConfig">,
): boolean {
  return (
    environment.serverConfig?.environment.alwaysOn === false &&
    (environment.connection.phase === "connecting" ||
      (environment.connection.phase === "reconnecting" &&
        environment.connection.awaitingApproval !== true))
  );
}

export function createEnvironmentSummaryAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
}) {
  const environmentIdsAtom = Atom.make((get) => {
    const next = orderedCatalogEntries(get(input.catalogValueAtom).entries).map(
      ([environmentId]) => environmentId,
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  });
  const identitiesAtom = Atom.make((get) => {
    const next = orderedCatalogEntries(get(input.catalogValueAtom).entries).map(
      ([environmentId, entry]) => ({
        environmentId,
        label: entry.target.label,
      }),
    );
    const previous = Option.getOrNull(
      get.self<ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>>(),
    );
    return previous !== null &&
      previous.length === next.length &&
      next.every(
        (value, index) =>
          value.environmentId === previous[index]?.environmentId &&
          value.label === previous[index]?.label,
      )
      ? previous
      : next;
  });
  const environmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const presentation = get(input.presentationAtom(environmentId));
      if (presentation === null) return null;
      const next = projectEnvironmentConnectionSummary(environmentId, presentation);
      const previous = Option.getOrNull(get.self<EnvironmentConnectionSummary | null>());
      if (
        previous !== null &&
        previous.environmentId === next.environmentId &&
        previous.environmentLabel === next.environmentLabel &&
        previous.displayUrl === next.displayUrl &&
        previous.isRelayManaged === next.isRelayManaged &&
        previous.isEnabled === next.isEnabled &&
        previous.isPinned === next.isPinned &&
        previous.connectionState === next.connectionState &&
        previous.connectionError === next.connectionError &&
        previous.connectionErrorTraceId === next.connectionErrorTraceId &&
        previous.awaitingApproval === next.awaitingApproval &&
        previous.isExpectedOffline === next.isExpectedOffline
      )
        return previous;
      return next;
    }),
  );
  const environmentsAtom = Atom.make((get) => {
    const next: Array<EnvironmentConnectionSummary> = [];
    for (const [environmentId] of orderedCatalogEntries(get(input.catalogValueAtom).entries)) {
      const environment = get(environmentAtom(environmentId));
      if (environment !== null) next.push(environment);
    }
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentConnectionSummary>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((value, index) => value === previous[index])
      ? previous
      : next;
  }).pipe(Atom.withLabel("environment-connection-summaries"));
  const connectedEnvironmentIdsAtom = Atom.make((get) => {
    const next = get(environmentIdsAtom).filter(
      (id) => get(environmentAtom(id))?.connectionState === "connected",
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  });
  const machineByIdAtom = Atom.make((get) => {
    const next = new Map(
      get(environmentIdsAtom).map(
        (environmentId) =>
          [
            environmentId,
            resolveEnvironmentMachineKind(
              get(input.presentationAtom(environmentId))?.serverConfig ?? null,
            ),
          ] as const,
      ),
    );
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentMachineKind>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  });
  const pullRequestsSupportedAtom = Atom.make((get) =>
    get(environmentIdsAtom).some(
      (environmentId) =>
        (get(input.presentationAtom(environmentId))?.serverConfig ?? null) !== null,
    ),
  );
  const issuesSupportedAtom = Atom.make((get) =>
    get(environmentIdsAtom).some(
      (environmentId) =>
        get(input.presentationAtom(environmentId))?.serverConfig?.environment.capabilities
          .issues === true,
    ),
  );
  return {
    environmentIdsAtom,
    connectedEnvironmentIdsAtom,
    identitiesAtom,
    environmentsAtom,
    machineByIdAtom,
    pullRequestsSupportedAtom,
    issuesSupportedAtom,
  };
}

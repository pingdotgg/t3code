import type { MarkedText } from "../errors/translatable.ts";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentMachineKind,
  type EnvironmentId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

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
  return left.phase === right.phase && left.error === right.error && left.traceId === right.traceId;
}

function sameRouteIds(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((routeId, index) => right[index] === routeId);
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

  // Connected environments whose config has arrived, as the rows a settings scope picker lists.
  // Only a change to which they are, their order, a label, an address or a machine kind replaces it.
  const configuredIdentitiesAtom = Atom.make((get) => {
    const next: Array<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly displayUrl: string | null;
      readonly machine: EnvironmentMachineKind;
    }> = [];
    for (const [environmentId, entry] of orderedCatalogEntries(
      get(input.catalogValueAtom).entries,
    )) {
      const presentation = get(presentationAtom(environmentId));
      if (presentation?.connection.phase === "connected" && presentation.serverConfig !== null) {
        next.push({
          environmentId,
          label: entry.target.label,
          displayUrl: connectionCatalogDisplayUrl(entry),
          machine: resolveEnvironmentMachineKind(presentation.serverConfig),
        });
      }
    }
    const previous = Option.getOrNull(get.self<typeof next>());
    return previous !== null &&
      previous.length === next.length &&
      next.every(
        (value, index) =>
          value.environmentId === previous[index]?.environmentId &&
          value.label === previous[index]?.label &&
          value.displayUrl === previous[index]?.displayUrl &&
          value.machine === previous[index]?.machine,
      )
      ? previous
      : next;
  }).pipe(Atom.withLabel("environment-configured-identities"));

  // Only the listed environments, in the listed order, so a view scoped to some of them is not
  // woken when another one's config, connection or catalog entry changes.
  const selectedPresentationsFamily = Atom.family((key: string) => {
    const environmentIds = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
    return Atom.make((get) => {
      const next = new Map<EnvironmentId, EnvironmentPresentation>();
      for (const environmentId of environmentIds) {
        const presentation = get(presentationAtom(environmentId));
        if (presentation !== null) {
          next.set(environmentId, presentation);
        }
      }
      const previous = Option.getOrNull(
        get.self<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>(),
      );
      return previous !== null && mapsEqual(previous, next) ? previous : next;
    });
  });
  const selectedPresentationsAtom = (environmentIds: ReadonlyArray<EnvironmentId>) =>
    selectedPresentationsFamily(JSON.stringify(environmentIds));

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

  return {
    presentationAtom,
    connectionAtom,
    connectionPhaseAtom,
    presentationsAtom,
    selectedPresentationsAtom,
    configuredIdentitiesAtom,
    serverConfigsAtom,
    providersByEnvironmentAtom,
    presentationsWithProvidersAtom,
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

function isExpectedOffline(environment: EnvironmentPresentation): boolean {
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
  // Which environments offer triage, as a set that a config push replaces only when it changes.
  const triageEnvironmentIdsAtom = Atom.make((get) => {
    const next = new Set(
      get(environmentIdsAtom).filter(
        (environmentId) =>
          get(input.presentationAtom(environmentId))?.serverConfig?.environment.capabilities
            .triage === true,
      ),
    );
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null &&
      previous.size === next.size &&
      [...next].every((environmentId) => previous.has(environmentId))
      ? previous
      : next;
  });
  return {
    environmentIdsAtom,
    connectedEnvironmentIdsAtom,
    triageEnvironmentIdsAtom,
    identitiesAtom,
    environmentsAtom,
    machineByIdAtom,
    pullRequestsSupportedAtom,
    issuesSupportedAtom,
  };
}

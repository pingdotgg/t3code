import {
  AVAILABLE_CONNECTION_STATE,
  type Connection,
  connectionProjectionPhase,
} from "@t3tools/client-runtime/connection";
import {
  managedRelayAuthBootstrapAtom,
  managedRelaySessionAtom,
  type ManagedRelayAuthBootstrapState,
} from "@t3tools/client-runtime/relay";
import { createCloudAdoptionStateAtom } from "@t3tools/client-runtime/state/relay";
import {
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
  createShellEnvironmentAtoms,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
} from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentCatalogState,
  enabledEnvironmentIds,
} from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";

export const shellEnvironment = createShellEnvironmentAtoms(connectionAtomRuntime);
export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);
export const environmentSnapshotAtom = createEnvironmentSnapshotAtom(environmentShell.stateAtom);

const NO_SHELL_STATUS_ATOM = Atom.make<EnvironmentShellStatus | null>(null).pipe(
  Atom.withLabel("web-environment-shell-status:none"),
);
const NO_SHELL_SNAPSHOT_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-environment-shell-has-snapshot:none"),
);

export function useEnvironmentShellStatus(
  environmentId: EnvironmentId | null,
): EnvironmentShellStatus | null {
  return useAtomValue(
    environmentId === null ? NO_SHELL_STATUS_ATOM : environmentShell.statusAtom(environmentId),
  );
}

export function useEnvironmentShellHasSnapshot(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_SHELL_SNAPSHOT_ATOM
      : environmentShell.hasSnapshotAtom(environmentId),
  );
}

let previousLiveEnvironmentIds: ReadonlySet<EnvironmentId> = new Set();
/** Environments whose threads reflect the server now, not a cache or a resync in flight. */
export const liveShellEnvironmentIdsAtom = Atom.make((get) => {
  const next = new Set<EnvironmentId>();
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    if (get(environmentShell.statusAtom(environmentId)) === "live") next.add(environmentId);
  }
  if (
    next.size === previousLiveEnvironmentIds.size &&
    [...next].every((environmentId) => previousLiveEnvironmentIds.has(environmentId))
  ) {
    return previousLiveEnvironmentIds;
  }
  previousLiveEnvironmentIds = next;
  return next;
}).pipe(Atom.withLabel("web-live-shell-environment-ids"));

export const allEnvironmentShellsBootstrappedAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady || !catalogHasExpectedPrimary(catalog, expectsPrimaryEnvironment())) {
    return false;
  }
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    if (Option.isSome(get(environmentShell.stateValueAtom(environmentId)).snapshot)) {
      continue;
    }
    const connection = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    // An enabled environment only reads as available until its supervisor publishes.
    if (
      connection.phase === "available" ||
      connectionProjectionPhase(connection) !== "disconnected"
    ) {
      return false;
    }
    if (connection.phase === "backoff" && connection.desired && connection.attempt <= 2) {
      return false;
    }
  }
  return true;
}).pipe(Atom.withLabel("web-all-environment-shells-bootstrapped"));

export type EmptyCatalogCloudDiscoveryState = "pending" | "settled" | "unavailable";

export const cloudAdoptionStateAtom = createCloudAdoptionStateAtom(connectionAtomRuntime);

export function resolveEmptyCatalogCloudDiscoveryState(
  auth: ManagedRelayAuthBootstrapState | "signed-in",
  sessionAccountId: string | null,
  adoption: Connection.CloudAdoptionState,
): EmptyCatalogCloudDiscoveryState {
  if (auth === "unavailable") return "unavailable";
  if (auth === "signed-in") {
    if (sessionAccountId === null || adoption.accountId !== sessionAccountId) {
      return "pending";
    }
    if (adoption.status === "settled") return "settled";
    if (adoption.status === "unavailable") return "unavailable";
    return "pending";
  }
  if (auth === "pending") {
    return adoption.accountId === null && adoption.status === "unavailable"
      ? "unavailable"
      : "pending";
  }
  if (adoption.accountId !== null) return "pending";
  if (adoption.status === "unavailable") return "unavailable";
  return adoption.status === "settled" || adoption.status === "unauthenticated"
    ? "settled"
    : "pending";
}

const emptyCatalogCloudDiscoveryAtom = Atom.make((get) => {
  const session = get(managedRelaySessionAtom);
  const auth: ManagedRelayAuthBootstrapState | "signed-in" =
    session !== null
      ? "signed-in"
      : hasCloudPublicConfig()
        ? get(managedRelayAuthBootstrapAtom)
        : "signed-out";
  return resolveEmptyCatalogCloudDiscoveryState(
    auth,
    session?.accountId ?? null,
    get(cloudAdoptionStateAtom),
  );
}).pipe(Atom.withLabel("web-empty-catalog-cloud-discovery"));

// Catalog can precede primary or cloud discovery; an empty catalog proves absence only once
// expected discovery and adoption settle.
function catalogIsComplete(
  catalog: EnvironmentCatalogState,
  requiresPrimaryEnvironment: boolean,
  readEmptyCatalogCloudDiscovery: () => EmptyCatalogCloudDiscoveryState,
  allowUnavailableDiscovery: boolean,
): boolean {
  if (!catalog.isReady) return false;
  if (!catalogHasExpectedPrimary(catalog, requiresPrimaryEnvironment)) return false;
  if (catalog.entries.size > 0) return true;
  const cloudDiscovery = readEmptyCatalogCloudDiscovery();
  return (
    cloudDiscovery === "settled" || (allowUnavailableDiscovery && cloudDiscovery === "unavailable")
  );
}

function catalogHasExpectedPrimary(
  catalog: EnvironmentCatalogState,
  requiresPrimaryEnvironment: boolean,
): boolean {
  return (
    !requiresPrimaryEnvironment ||
    Array.from(catalog.entries.values()).some(
      (entry) => entry.target._tag === "PrimaryConnectionTarget",
    )
  );
}

export function createAllEnvironmentProjectSnapshotsReadyAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly requiresPrimaryEnvironment: boolean;
  readonly emptyCatalogCloudDiscoveryAtom?: Atom.Atom<EmptyCatalogCloudDiscoveryState>;
}) {
  const cloudDiscoveryAtom = input.emptyCatalogCloudDiscoveryAtom ?? emptyCatalogCloudDiscoveryAtom;
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    if (
      !catalogIsComplete(
        catalog,
        input.requiresPrimaryEnvironment,
        () => get(cloudDiscoveryAtom),
        false,
      )
    ) {
      return false;
    }
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      const shell = get(input.shellStateValueAtom(environmentId));
      if (shell.status !== "live" || Option.isNone(shell.snapshot)) return false;
    }
    return true;
  }).pipe(Atom.withLabel("web-all-environment-project-snapshots-ready"));
}

export const allEnvironmentProjectSnapshotsReadyAtom =
  createAllEnvironmentProjectSnapshotsReadyAtom({
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    shellStateValueAtom: environmentShell.stateValueAtom,
    requiresPrimaryEnvironment: expectsPrimaryEnvironment(),
  });

/** Hosted clients and desktops with the local environment disabled never discover a primary. */
export function expectsPrimaryEnvironment(): boolean {
  return !isHostedStaticApp() && !isLocalEnvironmentDisabled();
}

export const allReachableShellsLiveAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (
    !catalogIsComplete(
      catalog,
      expectsPrimaryEnvironment(),
      () => get(emptyCatalogCloudDiscoveryAtom),
      true,
    )
  ) {
    return false;
  }
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    if (shell.status === "live" && Option.isSome(shell.snapshot)) continue;
    const state = AsyncResult.value(get(environmentCatalog.stateAtom(environmentId)));
    if (Option.isNone(state)) return false;
    const connection = state.value;
    const settledOffline =
      connection.phase === "offline" ||
      connection.phase === "blocked" ||
      (connection.phase === "backoff" && connection.attempt > 2);
    if (!settledOffline) return false;
  }
  return true;
}).pipe(Atom.withLabel("web-all-reachable-shells-live"));

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";

import * as Connection from "../connection/layer.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import {
  managedRelayAuthBootstrapAtom,
  managedRelaySessionAtom,
  type ManagedRelayAuthBootstrapState,
} from "../relay/managedRelayState.ts";
import { createRuntimeCommand } from "./runtime.ts";

export function createRelayEnvironmentDiscoveryAtoms<R, E>(
  runtime: Atom.AtomRuntime<RelayEnvironmentDiscovery.RelayEnvironmentDiscovery | R, E>,
) {
  const stateAtom = runtime.atom(
    Stream.unwrap(
      RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.pipe(
        Effect.map((discovery) => SubscriptionRef.changes(discovery.state)),
      ),
    ),
    { initialValue: RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE },
  );
  const stateValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(
      get(stateAtom),
      () => RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
    ),
  ).pipe(Atom.withLabel("relay-environment-discovery-value"));
  const refresh = createRuntimeCommand(runtime, {
    label: "relay-environment-discovery:refresh",
    concurrency: { mode: "singleFlight", key: () => "refresh" },
    execute: (_input: void) =>
      RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.pipe(
        Effect.flatMap((discovery) => discovery.refresh),
      ),
  });

  const refreshAfterMutation = createRuntimeCommand(runtime, {
    label: "relay-environment-discovery:refresh-after-mutation",
    concurrency: { mode: "serial", key: () => "refresh-after-mutation" },
    execute: (_input: void) =>
      RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.pipe(
        Effect.flatMap((discovery) => discovery.refresh),
      ),
  });

  return {
    stateAtom,
    stateValueAtom,
    refresh,
    refreshAfterMutation,
  };
}

export function createCloudAdoptionStateAtom<R, E>(
  runtime: Atom.AtomRuntime<Connection.CloudEnvironmentAdoption | R, E>,
) {
  const stateAtom = runtime.atom(
    Stream.unwrap(
      Connection.CloudEnvironmentAdoption.pipe(
        Effect.map((adoption) => SubscriptionRef.changes(adoption.state)),
      ),
    ),
    { initialValue: Connection.INITIAL_CLOUD_ADOPTION_STATE },
  );
  return Atom.make((get) =>
    AsyncResult.getOrElse(get(stateAtom), () => Connection.INITIAL_CLOUD_ADOPTION_STATE),
  ).pipe(Atom.withLabel("cloud-environment-adoption-state"));
}

export type EmptyCatalogCloudDiscoveryState = "pending" | "settled" | "unavailable";

export function resolveEmptyCatalogCloudDiscoveryState(
  auth: ManagedRelayAuthBootstrapState | "signed-in",
  sessionAccountId: string | null,
  adoption: Connection.CloudAdoptionState,
  sessionId?: number | null,
): EmptyCatalogCloudDiscoveryState {
  if (auth === "unavailable") return "unavailable";
  if (auth === "signed-in") {
    if (
      sessionAccountId === null ||
      adoption.accountId !== sessionAccountId ||
      (sessionId !== undefined && (adoption.sessionId ?? null) !== sessionId)
    ) {
      return "pending";
    }
    if (adoption.status === "settled") return "settled";
    if (adoption.status === "unavailable" || adoption.status === "unauthenticated") {
      return "unavailable";
    }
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

export function createEmptyCatalogCloudDiscoveryAtom(
  adoptionAtom: Atom.Atom<Connection.CloudAdoptionState>,
  options: {
    readonly hasCloudConfig: () => boolean;
    readonly label: string;
  },
): Atom.Atom<EmptyCatalogCloudDiscoveryState> {
  return Atom.make((get) => {
    const session = get(managedRelaySessionAtom);
    const auth: ManagedRelayAuthBootstrapState | "signed-in" =
      session !== null
        ? "signed-in"
        : options.hasCloudConfig()
          ? get(managedRelayAuthBootstrapAtom)
          : "signed-out";
    return resolveEmptyCatalogCloudDiscoveryState(
      auth,
      session?.accountId ?? null,
      get(adoptionAtom),
      session?.sessionId ?? null,
    );
  }).pipe(Atom.withLabel(options.label));
}

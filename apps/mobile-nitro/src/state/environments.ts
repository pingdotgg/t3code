import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  reuseProvidersIgnoringCheckedAt,
  stripPresentationHostPressure,
  type PresentationServerConfig,
} from "@t3tools/client-runtime/state/presentation";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
} from "@t3tools/client-runtime/state/shell";
import { createMcpFailuresAtom } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import { serverEnvironment } from "./server.ts";

export { environmentCatalog };

function sameMapEntries<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) return false;
  const leftIter = left.entries();
  const rightIter = right.entries();
  for (let index = 0; index < left.size; index += 1) {
    const leftEntry = leftIter.next().value!;
    const rightEntry = rightIter.next().value!;
    if (leftEntry[0] !== rightEntry[0] || leftEntry[1] !== rightEntry[1]) return false;
  }
  return true;
}

const presentationConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    stripPresentationHostPressure(
      get(serverEnvironment.configValueAtom(environmentId)),
      Option.getOrNull(get.self<PresentationServerConfig | null>()),
    ),
  ).pipe(Atom.withLabel(`nitro:environment-presentation-config:${environmentId}`)),
);

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: presentationConfigAtom,
});

const environmentProvidersIgnoringCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ServerProvider> | null => {
    const providers = get(serverEnvironment.providersValueAtom(environmentId));
    if (providers === null) return null;
    return reuseProvidersIgnoringCheckedAt(
      Option.getOrNull(get.self<ReadonlyArray<ServerProvider> | null>()),
      providers,
    );
  }).pipe(Atom.withLabel(`nitro:environment-providers-ignoring-checked-at:${environmentId}`)),
);

const providersByEnvironmentIgnoringCheckedAtAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const providers = get(environmentProvidersIgnoringCheckedAtAtom(environmentId));
    if (providers !== null) next.set(environmentId, providers);
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>>(),
  );
  return previous !== null && sameMapEntries(previous, next) ? previous : next;
}).pipe(Atom.withLabel("nitro:environment-providers-ignoring-checked-at"));

export const presentationsWithProvidersIgnoringCheckedAtAtom =
  environmentPresentations.presentationsWithProvidersIgnoringCheckedAtAtom;

export const mcpFailuresByEnvironmentAtom = createMcpFailuresAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersByEnvironmentAtom: providersByEnvironmentIgnoringCheckedAtAtom,
});

export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);
export const environmentSnapshotAtom = createEnvironmentSnapshotAtom(environmentShell.stateAtom);

/** Changes the address of a paired environment; its server sets its name. */
export const updateBearerConnection = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:update-bearer",
  concurrency: {
    mode: "serial",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
  },
  execute: (input: { readonly environmentId: EnvironmentId; readonly httpBaseUrl: string }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
    ),
});

export const connectPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:connect-pairing-url",
  concurrency: { mode: "singleFlight", key: (pairingUrl: string) => pairingUrl },
  execute: (pairingUrl: string) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerPairing({ pairingUrl })),
    ),
});

export const connectExpectedPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:connect-expected-pairing-url",
  concurrency: {
    mode: "singleFlight",
    key: (input: { readonly pairingUrl: string; readonly expectedEnvironmentId: EnvironmentId }) =>
      input.pairingUrl,
  },
  execute: (input: {
    readonly pairingUrl: string;
    readonly expectedEnvironmentId: EnvironmentId;
  }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerPairing(input)),
    ),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.reaches(input)),
    ),
});

export const pairRouteDirectly = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:pair-route-directly",
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.DirectPairingInput) => input.routeId,
  },
  execute: (input: ConnectionOnboarding.DirectPairingInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.pairDirectly(input)),
    ),
});

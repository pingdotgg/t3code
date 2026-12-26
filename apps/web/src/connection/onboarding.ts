import {
  ConnectionBlockedError,
  ConnectionOnboarding,
  EnvironmentRegistry,
  type RelayConnectionRegistration,
} from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "./runtime";

const onboardingScheduler = createAtomCommandScheduler();

export const getRemoteEnvironmentsDenial = async () =>
  (await window.desktopBridge?.getRemoteEnvironmentsDenial?.()) ?? null;

// The desktop main process enforces the policy; asking first keeps a one-time code unspent.
const requireRemoteEnvironments = Effect.gen(function* () {
  const detail = yield* Effect.promise(getRemoteEnvironmentsDenial);
  if (detail !== null) return yield* new ConnectionBlockedError({ reason: "permission", detail });
});

const remoteOnboarding = Effect.andThen(
  requireRemoteEnvironments,
  ConnectionOnboarding.ConnectionOnboarding,
);

export const connectPairing = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:connect-pairing",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.PairingConnectionInput) => JSON.stringify(input),
  },
  execute: (input: ConnectionOnboarding.PairingConnectionInput) =>
    remoteOnboarding.pipe(Effect.flatMap((onboarding) => onboarding.registerPairing(input))),
});

export const connectSshEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:connect-ssh",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: { readonly target: DesktopSshEnvironmentTarget }) => JSON.stringify(input.target),
  },
  execute: (input: ConnectionOnboarding.SshConnectionInput) =>
    remoteOnboarding.pipe(Effect.flatMap((onboarding) => onboarding.registerSsh(input))),
});

export const connectRelayEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:connect-relay",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: RelayConnectionRegistration) => input.target.environmentId,
  },
  execute: (input: RelayConnectionRegistration) =>
    requireRemoteEnvironments.pipe(
      Effect.andThen(EnvironmentRegistry.EnvironmentRegistry),
      Effect.flatMap((registry) => registry.register(input)),
    ),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    remoteOnboarding.pipe(Effect.flatMap((onboarding) => onboarding.reaches(input))),
});

export const pairRouteDirectly = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:pair-route-directly",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.DirectPairingInput) => input.routeId,
  },
  execute: (input: ConnectionOnboarding.DirectPairingInput) =>
    remoteOnboarding.pipe(Effect.flatMap((onboarding) => onboarding.pairDirectly(input))),
});

import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import {
  connectLinkedEnvironment,
  type LinkedEnvironmentConnection,
} from "@t3tools/client-runtime/linked-thread";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { DesktopSshEnvironmentTarget, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "./runtime";

const onboardingScheduler = createAtomCommandScheduler();

const linkedEnvironmentConnections = new Map<EnvironmentId, Promise<LinkedEnvironmentConnection>>();

/** Share code issuance and redemption while a linked destination is being connected. */
export function connectToLinkedEnvironment(
  environmentId: EnvironmentId,
  options: Parameters<typeof connectLinkedEnvironment>[0],
) {
  const pending = linkedEnvironmentConnections.get(environmentId);
  if (pending !== undefined) return pending;
  const connection = connectLinkedEnvironment(options).finally(() => {
    linkedEnvironmentConnections.delete(environmentId);
  });
  linkedEnvironmentConnections.set(environmentId, connection);
  return connection;
}

export const connectPairing = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:connect-pairing",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.PairingConnectionInput) => JSON.stringify(input),
  },
  execute: (input: ConnectionOnboarding.PairingConnectionInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerPairing(input)),
    ),
});

export const connectSshEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:connect-ssh",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: { readonly target: DesktopSshEnvironmentTarget }) => JSON.stringify(input.target),
  },
  execute: (input: ConnectionOnboarding.SshConnectionInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerSsh(input)),
    ),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.reaches(input)),
    ),
});

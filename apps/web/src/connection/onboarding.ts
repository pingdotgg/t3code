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

const linkedEnvironmentConnections = new Map<
  EnvironmentId,
  { viaEnvironmentId: EnvironmentId; result: Promise<LinkedEnvironmentConnection> }
>();

/** Share pending pairing by destination. A failure only settles callers using that peer. */
export async function connectToLinkedEnvironment(
  environmentId: EnvironmentId,
  options: Parameters<typeof connectLinkedEnvironment>[0] & {
    readonly viaEnvironmentId: EnvironmentId;
  },
) {
  const { viaEnvironmentId } = options;
  let pending = linkedEnvironmentConnections.get(environmentId);
  while (pending !== undefined) {
    const outcome = await pending.result;
    if (outcome.type === "connected" || pending.viaEnvironmentId === viaEnvironmentId) {
      return outcome;
    }
    pending = linkedEnvironmentConnections.get(environmentId);
  }
  const result = connectLinkedEnvironment(options).finally(() => {
    linkedEnvironmentConnections.delete(environmentId);
  });
  linkedEnvironmentConnections.set(environmentId, { viaEnvironmentId, result });
  return result;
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

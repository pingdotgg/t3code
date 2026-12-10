import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { DesktopSshEnvironmentTarget, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "./runtime";

const onboardingScheduler = createAtomCommandScheduler();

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

export const pairRouteDirectly = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:pair-route-directly",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.DirectPairingInput) => input.routeId,
  },
  execute: (input: ConnectionOnboarding.DirectPairingInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.pairDirectly(input)),
    ),
});

/**
 * The three steps of reaching a machine behind a company gateway. Begin shows the gateway's own
 * sign-in when it asks, so only a person's action may start it.
 */
export const beginGatewaySignIn = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:gateway-begin",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.GatewaySignInInput) => JSON.stringify(input),
  },
  execute: (input: ConnectionOnboarding.GatewaySignInInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.beginGateway(input)),
    ),
});

export const completeGatewaySignIn = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:gateway-complete",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: { readonly signIn: ConnectionOnboarding.GatewaySignIn }) => input.signIn.profileId,
  },
  execute: (input: {
    readonly signIn: ConnectionOnboarding.GatewaySignIn;
    readonly grant: ConnectionOnboarding.GatewayGrant;
    readonly acceptAnotherAccount?: boolean;
  }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) =>
        onboarding.completeGateway(input.signIn, input.grant, {
          acceptAnotherAccount: input.acceptAnotherAccount === true,
        }),
      ),
    ),
});

export const cancelGatewaySignIn = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:gateway-cancel",
  execute: (signIn: ConnectionOnboarding.GatewaySignIn) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.cancelGateway(signIn)),
    ),
});

/** Signs in again on a saved gateway route. Only a person's action may start it. */
export const resumeGatewaySignIn = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:gateway-resume",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.GatewayResumeInput) => JSON.stringify(input),
  },
  execute: (input: ConnectionOnboarding.GatewayResumeInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.resumeGateway(input)),
    ),
});

export const signOutGatewayRoute = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connection:gateway-sign-out",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
  },
  execute: (input: { readonly environmentId: EnvironmentId; readonly removing?: boolean }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) =>
        onboarding.signOutGateway(input.environmentId, { removing: input.removing === true }),
      ),
    ),
});

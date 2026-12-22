import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";

import { type ConnectTunnelSwitchInput, switchConnectTunnel } from "@t3tools/client-runtime/relay";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  checkCloudReachability,
  linkEnvironmentToCloud,
  readCloudLinkState,
  type CloudLinkMode,
  type CloudLinkTarget,
  unlinkEnvironmentFromCloud,
  updateCloudPreferences,
} from "./linkEnvironment";

const cloudLinkScheduler = createAtomCommandScheduler();
const cloudLinkConcurrency = {
  mode: "serial" as const,
  key: (input: { readonly target: CloudLinkTarget }) => input.target.environmentId,
};

export const linkEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:link-environment",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: (input: {
    readonly target: CloudLinkTarget;
    readonly clerkToken: string;
    readonly mode?: CloudLinkMode;
  }) => linkEnvironmentToCloud(input),
});

export const unlinkEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:unlink-environment",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: (input: { readonly target: CloudLinkTarget; readonly clerkToken: string | null }) =>
    unlinkEnvironmentFromCloud(input),
});

export const switchEnvironmentTunnel = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:switch-tunnel",
  scheduler: cloudLinkScheduler,
  concurrency: {
    mode: "serial",
    key: (input: ConnectTunnelSwitchInput) => input.accountId,
  },
  execute: (input, registry) => switchConnectTunnel(registry, input),
});

export const updateEnvironmentPreferences = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:update-environment-preferences",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: (input: {
    readonly target: CloudLinkTarget;
    readonly publishAgentActivity: boolean;
    readonly holdWebhooksWhileOffline?: boolean;
  }) => updateCloudPreferences(input),
});

export const checkReachability = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:check-reachability",
  execute: (input: { readonly target: CloudLinkTarget }) => checkCloudReachability(input),
});

export const readLinkState = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:read-link-state",
  execute: (input: { readonly target: CloudLinkTarget }) => readCloudLinkState(input),
});

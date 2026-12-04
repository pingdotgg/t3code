import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  checkCloudReachability,
  linkEnvironmentToCloud,
  readCloudLinkState,
  setCloudRemoteAccess,
  setCloudWebhookHold,
  type CloudLinkMode,
  type CloudLinkTarget,
  unlinkEnvironmentFromCloud,
} from "./linkEnvironment";

const cloudLinkScheduler = createAtomCommandScheduler();
const cloudLinkConcurrency = {
  mode: "serial" as const,
  key: (input: { readonly target: CloudLinkTarget }) => input.target.environmentId,
};

/** Links the environment to the signed-in account; `managed` also turns on remote access. */
export const linkEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:link-environment",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: (input: { readonly target: CloudLinkTarget; readonly mode?: CloudLinkMode }) =>
    linkEnvironmentToCloud(input),
});

/** Turns the managed tunnel on or off for an environment that stays linked. */
export const setRemoteAccess = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:set-remote-access",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: (input: { readonly target: CloudLinkTarget; readonly enabled: boolean }) =>
    setCloudRemoteAccess(input),
});

export const setWebhookHold = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:set-webhook-hold",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: (input: { readonly target: CloudLinkTarget; readonly enabled: boolean }) =>
    setCloudWebhookHold(input),
});

export const checkReachability = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:check-reachability",
  execute: (input: { readonly target: CloudLinkTarget }) => checkCloudReachability(input),
});

export const readLinkState = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:read-link-state",
  execute: (input: { readonly target: CloudLinkTarget }) => readCloudLinkState(input),
});

export const unlinkEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:unlink-environment",
  scheduler: cloudLinkScheduler,
  concurrency: cloudLinkConcurrency,
  execute: (input: { readonly target: CloudLinkTarget }) => unlinkEnvironmentFromCloud(input),
});

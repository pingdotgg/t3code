import { createCloudLinkCommands } from "@t3tools/client-runtime/cloud-link";
import { type ConnectTunnelSwitchInput, switchConnectTunnel } from "@t3tools/client-runtime/relay";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { getMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { resolveCloudPublicConfig } from "./publicConfig";
import { ensureRelayClientAvailable } from "./relayClientInstall";

export const cloudLinkCommands = createCloudLinkCommands(
  connectionAtomRuntime,
  "web",
  Effect.map(
    Effect.promise(() => getMessages()),
    (m) => ({
      relayUrl: resolveCloudPublicConfig().relayUrl,
      m,
      prepareTunnel: ensureRelayClientAvailable,
    }),
  ),
);

export const {
  link: linkEnvironment,
  unlink: unlinkEnvironment,
  updatePreferences: updateEnvironmentPreferences,
  checkReachability,
  readLinkState,
} = cloudLinkCommands;

export const switchEnvironmentTunnel = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:switch-tunnel",
  concurrency: {
    mode: "serial",
    key: (input: ConnectTunnelSwitchInput) => input.accountId,
  },
  execute: (input, registry) => switchConnectTunnel(registry, input),
});

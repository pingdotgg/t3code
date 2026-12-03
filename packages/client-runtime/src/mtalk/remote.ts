import { WS_METHODS } from "@t3tools/contracts";
export { sortPublishedEndpoints } from "@t3tools/shared/mtalk/githubApp";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

export function createMtalkRemoteEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  return {
    tunnelStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:tunnel:status",
      tag: WS_METHODS.mtalkTunnelStatus,
    }),
    tunnelStatusCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:tunnel:status-command",
      tag: WS_METHODS.mtalkTunnelStatus,
    }),
    tunnelConfigure: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:tunnel:configure",
      tag: WS_METHODS.mtalkTunnelConfigure,
    }),
    tunnelDisconnect: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:tunnel:disconnect",
      tag: WS_METHODS.mtalkTunnelDisconnect,
    }),
    profileStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:profile:status",
      tag: WS_METHODS.mtalkProfileStatus,
    }),
    profileStatusCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:status-command",
      tag: WS_METHODS.mtalkProfileStatus,
    }),
    profileStartDeviceAuth: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:start-device-auth",
      tag: WS_METHODS.mtalkProfileStartDeviceAuth,
    }),
    profilePollDeviceAuth: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:poll-device-auth",
      tag: WS_METHODS.mtalkProfilePollDeviceAuth,
    }),
    profileConfigure: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:configure",
      tag: WS_METHODS.mtalkProfileConfigure,
    }),
    profileSyncNow: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:sync-now",
      tag: WS_METHODS.mtalkProfileSyncNow,
    }),
    profileSignOut: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:sign-out",
      tag: WS_METHODS.mtalkProfileSignOut,
    }),
    profileMintRemotePairing: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:mint-remote-pairing",
      tag: WS_METHODS.mtalkProfileMintRemotePairing,
    }),
    updateCheck: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:update:check",
      tag: WS_METHODS.mtalkUpdateCheck,
    }),
    updateApply: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:update:apply",
      tag: WS_METHODS.mtalkUpdateApply,
    }),
  };
}

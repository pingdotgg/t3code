import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createSshEnvironmentsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:ssh-environments:list",
    tag: WS_METHODS.sshEnvironmentsList,
    staleTimeMs: 10_000,
  });

  const listShared = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:ssh-environments:list-shared",
    tag: WS_METHODS.sshEnvironmentsListShared,
    staleTimeMs: 15_000,
  });

  const bridgePeerTokens = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:ssh-environments:bridge-peer-tokens",
    tag: WS_METHODS.sshEnvironmentsListBridgePeerTokens,
    staleTimeMs: 10_000,
  });

  // Bumped whenever an SSH bridge host changes reachability or revokes access so peer link lists
  // on other environments re-probe bridged targets instead of holding stale status.
  const bridgeReachabilityVersion = Atom.make(0).pipe(
    Atom.keepAlive,
    Atom.withLabel("environment-data:ssh-environments:bridge-reachability-version"),
  );

  const bumpBridgeReachability = (registry: AtomRegistry.AtomRegistry) => {
    registry.set(bridgeReachabilityVersion, registry.get(bridgeReachabilityVersion) + 1);
  };

  const refreshHosts = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.refresh(list({ environmentId, input: {} }));
    registry.refresh(listShared({ environmentId, input: {} }));
  };

  const refreshTokens = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.refresh(bridgePeerTokens({ environmentId, input: {} }));
  };

  const refreshHostsAndBridge = (
    target: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      refreshHosts(registry, target.environmentId);
      bumpBridgeReachability(registry);
    });

  return {
    list,
    listShared,
    bridgePeerTokens,
    bridgeReachabilityVersion,
    discover: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:discover",
      tag: WS_METHODS.sshEnvironmentsDiscover,
    }),
    add: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:add",
      tag: WS_METHODS.sshEnvironmentsAdd,
      onSuccess: (target, registry) =>
        Effect.sync(() => refreshHosts(registry, target.environmentId)),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:remove",
      tag: WS_METHODS.sshEnvironmentsRemove,
      onSuccess: (target, registry) =>
        Effect.sync(() => {
          refreshHosts(registry, target.environmentId);
          refreshTokens(registry, target.environmentId);
          bumpBridgeReachability(registry);
        }),
    }),
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:connect",
      tag: WS_METHODS.sshEnvironmentsConnect,
      onSuccess: refreshHostsAndBridge,
    }),
    disconnect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:disconnect",
      tag: WS_METHODS.sshEnvironmentsDisconnect,
      onSuccess: refreshHostsAndBridge,
    }),
    setBridgeEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:set-bridge-enabled",
      tag: WS_METHODS.sshEnvironmentsSetBridgeEnabled,
      onSuccess: refreshHostsAndBridge,
    }),
    mintBridgeClientPairing: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:mint-bridge-client-pairing",
      tag: WS_METHODS.sshEnvironmentsMintBridgeClientPairing,
    }),
    mintBridgePeerPairing: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:mint-bridge-peer-pairing",
      tag: WS_METHODS.sshEnvironmentsMintBridgePeerPairing,
      onSuccess: (target, registry) =>
        Effect.sync(() => refreshTokens(registry, target.environmentId)),
    }),
    revokeBridgePeerToken: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:revoke-bridge-peer-token",
      tag: WS_METHODS.sshEnvironmentsRevokeBridgePeerToken,
      onSuccess: (target, registry) =>
        Effect.sync(() => {
          refreshTokens(registry, target.environmentId);
          bumpBridgeReachability(registry);
        }),
    }),
  };
}

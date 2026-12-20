import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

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

  const refreshHosts = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId, input: {} }));
      registry.refresh(listShared({ environmentId, input: {} }));
    });

  const refreshTokens = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(bridgePeerTokens({ environmentId, input: {} }));
    });

  return {
    list,
    listShared,
    bridgePeerTokens,
    discover: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:discover",
      tag: WS_METHODS.sshEnvironmentsDiscover,
    }),
    add: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:add",
      tag: WS_METHODS.sshEnvironmentsAdd,
      onSuccess: (target, registry) => refreshHosts(registry, target.environmentId),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:remove",
      tag: WS_METHODS.sshEnvironmentsRemove,
      onSuccess: (target, registry) =>
        Effect.all(
          [
            refreshHosts(registry, target.environmentId),
            refreshTokens(registry, target.environmentId),
          ],
          { discard: true },
        ),
    }),
    connect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:connect",
      tag: WS_METHODS.sshEnvironmentsConnect,
      onSuccess: (target, registry) => refreshHosts(registry, target.environmentId),
    }),
    disconnect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:disconnect",
      tag: WS_METHODS.sshEnvironmentsDisconnect,
      onSuccess: (target, registry) => refreshHosts(registry, target.environmentId),
    }),
    setBridgeEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:set-bridge-enabled",
      tag: WS_METHODS.sshEnvironmentsSetBridgeEnabled,
      onSuccess: (target, registry) => refreshHosts(registry, target.environmentId),
    }),
    mintBridgeClientPairing: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:mint-bridge-client-pairing",
      tag: WS_METHODS.sshEnvironmentsMintBridgeClientPairing,
    }),
    mintBridgePeerPairing: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:mint-bridge-peer-pairing",
      tag: WS_METHODS.sshEnvironmentsMintBridgePeerPairing,
      onSuccess: (target, registry) => refreshTokens(registry, target.environmentId),
    }),
    revokeBridgePeerToken: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ssh-environments:revoke-bridge-peer-token",
      tag: WS_METHODS.sshEnvironmentsRevokeBridgePeerToken,
      onSuccess: (target, registry) => refreshTokens(registry, target.environmentId),
    }),
  };
}

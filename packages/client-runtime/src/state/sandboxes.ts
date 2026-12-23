import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createSandboxEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const resources = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:sandboxes:resources",
    tag: WS_METHODS.sandboxesList,
    staleTimeMs: 5_000,
  });
  const conversations = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:sandboxes:conversations",
    tag: WS_METHODS.sandboxesListConversations,
    staleTimeMs: 5_000,
  });
  return {
    serviceStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:sandboxes:service-status",
      tag: WS_METHODS.sandboxesServiceStatus,
      staleTimeMs: Infinity,
      idleTtlMs: 60_000,
    }),
    resources,
    conversations,
    startConversation: createEnvironmentRpcCommand(runtime, {
      label: "sandboxes:startConversation",
      tag: WS_METHODS.sandboxesStartConversation,
      onSettled: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(resources({ environmentId, input: {} }));
          registry.refresh(conversations({ environmentId, input: { id: input.id } }));
          registry.refresh(conversations({ environmentId, input: { id: input.id, limit: 20 } }));
        }),
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "sandboxes:create",
      tag: WS_METHODS.sandboxesCreate,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(resources({ environmentId, input: {} }))),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "sandboxes:delete",
      tag: WS_METHODS.sandboxesDelete,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(resources({ environmentId, input: {} }))),
    }),
    exec: createEnvironmentRpcCommand(runtime, {
      label: "sandboxes:exec",
      tag: WS_METHODS.sandboxesExec,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(resources({ environmentId, input: {} }))),
    }),
    inventory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:sandboxes:inventory",
      tag: WS_METHODS.serverGetSandboxInventory,
      staleTimeMs: 10_000,
    }),
  };
}

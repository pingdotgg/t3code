import { type EnvironmentId, type ProjectId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const PROJECT_CONTEXT_IDLE_TTL_MS = 5 * 60_000;

export function createProjectContextAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:project-context:get",
    tag: WS_METHODS.projectContextGet,
    staleTimeMs: 5_000,
    idleTtlMs: PROJECT_CONTEXT_IDLE_TTL_MS,
  });

  const refreshContext = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(get({ environmentId, input: { projectId } })));

  const setInstructions = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:set-instructions",
    tag: WS_METHODS.projectContextSetInstructions,
    onSuccess: (target, registry) =>
      refreshContext(target.environmentId, target.input.projectId, registry),
  });

  const upsertMemory = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:upsert-memory",
    tag: WS_METHODS.projectContextUpsertMemory,
    onSuccess: (target, registry) =>
      refreshContext(target.environmentId, target.input.projectId, registry),
  });

  const setMemoryStatus = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:set-memory-status",
    tag: WS_METHODS.projectContextSetMemoryStatus,
    onSuccess: (target, registry) =>
      refreshContext(target.environmentId, target.input.projectId, registry),
  });

  const addLibraryItem = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:add-library-item",
    tag: WS_METHODS.projectContextAddLibraryItem,
    onSuccess: (target, registry) =>
      refreshContext(target.environmentId, target.input.projectId, registry),
  });

  const setLibraryItemArchived = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:set-library-item-archived",
    tag: WS_METHODS.projectContextSetLibraryItemArchived,
    onSuccess: (target, registry) =>
      refreshContext(target.environmentId, target.input.projectId, registry),
  });

  const removeLibraryItem = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:remove-library-item",
    tag: WS_METHODS.projectContextRemoveLibraryItem,
    onSuccess: (target, registry) =>
      refreshContext(target.environmentId, target.input.projectId, registry),
  });

  return {
    get,
    setInstructions,
    upsertMemory,
    setMemoryStatus,
    addLibraryItem,
    setLibraryItemArchived,
    removeLibraryItem,
  };
}

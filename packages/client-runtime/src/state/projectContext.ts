import {
  type EnvironmentId,
  type ProjectContextGetInput,
  type ProjectId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribeDynamicWithSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

const PROJECT_CONTEXT_IDLE_TTL_MS = 5 * 60_000;

export function createProjectContextAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const sessionIds = new WeakMap<RpcSession, number>();
  let nextSessionId = 0;

  const changeStream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:project-context:changes",
    idleTtlMs: 0,
    subscribe: (input: ProjectContextGetInput) =>
      subscribeDynamicWithSession(WS_METHODS.projectContextSubscribeChanges, () =>
        Effect.succeed(input),
      ).pipe(
        Stream.map(([session, revision]) => {
          let sessionId = sessionIds.get(session);
          if (sessionId === undefined) {
            sessionId = nextSessionId += 1;
            sessionIds.set(session, sessionId);
          }
          return `${sessionId}:${revision}`;
        }),
        Stream.changes,
      ),
  });

  const changeRevision = Atom.family((key: string) => {
    const [environmentId, projectId] = JSON.parse(key) as [EnvironmentId, ProjectId];
    return Atom.map(changeStream({ environmentId, input: { projectId } }), (result) =>
      AsyncResult.getOrElse(result, () => null),
    ).pipe(
      Atom.withLabel(
        `environment-data:project-context:change-revision:${environmentId}:${projectId}`,
      ),
    );
  });

  const cloudEnvStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:cloud-env:status",
    tag: WS_METHODS.cloudEnvStatus,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const notifyCoordinator = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project:notify-coordinator",
    tag: WS_METHODS.projectNotifyCoordinator,
  });
  const cloudEnvApply = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:cloud-env:apply",
    tag: WS_METHODS.cloudEnvApply,
  });
  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:project-context:get",
    tag: WS_METHODS.projectContextGet,
    staleTimeMs: 0,
    idleTtlMs: PROJECT_CONTEXT_IDLE_TTL_MS,
    refreshTrigger: ({ environmentId, input }) =>
      changeRevision(JSON.stringify([environmentId, input.projectId])),
  });

  const refreshContext = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      const atom = get({ environmentId, input: { projectId } });
      let cacheAtom: Atom.Atom<unknown> = atom;
      while (cacheAtom.initialValueTarget !== undefined) {
        cacheAtom = cacheAtom.initialValueTarget;
      }
      if (!registry.getNodes().has(cacheAtom)) return;
      const current = registry.get(cacheAtom);
      if (AsyncResult.isAsyncResult(current) && current.waiting) return;
      registry.refresh(cacheAtom);
    });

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

  const setMemoryPinned = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:set-memory-pinned",
    tag: WS_METHODS.projectContextSetMemoryPinned,
    onSuccess: (target, registry) =>
      refreshContext(target.environmentId, target.input.projectId, registry),
  });

  const removeMemory = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:remove-memory",
    tag: WS_METHODS.projectContextRemoveMemory,
    onSuccess: (target, registry) =>
      refreshContext(target.environmentId, target.input.projectId, registry),
  });

  const runMemoryAudit = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:run-memory-audit",
    tag: WS_METHODS.projectContextRunMemoryAudit,
  });

  const applyMemoryAudit = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:project-context:apply-memory-audit",
    tag: WS_METHODS.projectContextApplyMemoryAudit,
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
    cloudEnvStatus,
    cloudEnvApply,
    notifyCoordinator,
    setInstructions,
    upsertMemory,
    setMemoryStatus,
    setMemoryPinned,
    removeMemory,
    runMemoryAudit,
    applyMemoryAudit,
    addLibraryItem,
    setLibraryItemArchived,
    removeLibraryItem,
  };
}

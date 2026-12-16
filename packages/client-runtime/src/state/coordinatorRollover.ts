import {
  type CoordinatorRolloverGetStatusInput,
  type EnvironmentId,
  type ThreadId,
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

const COORDINATOR_ROLLOVER_IDLE_TTL_MS = 2 * 60_000;
const COORDINATOR_ROLLOVER_CACHE_POLL_INTERVAL_MS = 30_000;

export function createCoordinatorRolloverAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const sessionIds = new WeakMap<RpcSession, number>();
  let nextSessionId = 0;

  const changeStream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:coordinator-rollover:changes",
    idleTtlMs: 0,
    subscribe: (input: CoordinatorRolloverGetStatusInput) =>
      subscribeDynamicWithSession(WS_METHODS.coordinatorRolloverSubscribeChanges, () =>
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
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.map(changeStream({ environmentId, input: { threadId } }), (result) =>
      AsyncResult.getOrElse(result, () => null),
    ).pipe(
      Atom.withLabel(
        `environment-data:coordinator-rollover:change-revision:${environmentId}:${threadId}`,
      ),
    );
  });

  const getStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:coordinator-rollover:status",
    tag: WS_METHODS.coordinatorRolloverGetStatus,
    staleTimeMs: 0,
    idleTtlMs: COORDINATOR_ROLLOVER_IDLE_TTL_MS,
    refreshIntervalMs: COORDINATOR_ROLLOVER_CACHE_POLL_INTERVAL_MS,
    refreshTrigger: ({ environmentId, input }) =>
      changeRevision(JSON.stringify([environmentId, input.threadId])),
  });

  const refreshStatus = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      const atom = getStatus({ environmentId, input: { threadId } });
      let cacheAtom: Atom.Atom<unknown> = atom;
      while (cacheAtom.initialValueTarget !== undefined) {
        cacheAtom = cacheAtom.initialValueTarget;
      }
      if (!registry.getNodes().has(cacheAtom)) return;
      const current = registry.get(cacheAtom);
      if (AsyncResult.isAsyncResult(current) && current.waiting) return;
      registry.refresh(cacheAtom);
    });

  const trigger = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:coordinator-rollover:trigger",
    tag: WS_METHODS.coordinatorRolloverTrigger,
    onSuccess: (target, registry) =>
      refreshStatus(target.environmentId, target.input.threadId, registry),
  });

  return {
    getStatus,
    trigger,
  };
}

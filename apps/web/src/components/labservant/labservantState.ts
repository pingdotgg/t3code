import {
  type EnvironmentId,
  LABSERVANT_WS_METHODS,
  type LabServantJobSummary,
  type LabServantOutputTarget,
  type LabServantSnapshot,
} from "@t3tools/contracts";
import { subscribe } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import * as Stream from "effect/Stream";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useServerConfigs } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import type { LabServantEnvironmentSectionsProps } from "./environment";
import { applyLabServantUpdate, labservantTargetAtom } from "./labservantState.logic";

const OUTPUT_LIMIT = 64 * 1024;

export interface LabServantFeed {
  readonly snapshot: LabServantSnapshot;
  /** Set on the update that says a job just finished; null on every other. */
  readonly finished: LabServantJobSummary | null;
}

/**
 * @public Notifications (T8) read it. The one LabServant subscription per environment: the live
 * snapshot plus each `jobFinished`. Subscribe only where LabServant is on.
 */
export const labservantFeed = createEnvironmentSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:labservant:live",
  subscribe: (input: Record<string, never>) =>
    subscribe(LABSERVANT_WS_METHODS.subscribe, input).pipe(
      Stream.mapAccum(
        (): LabServantSnapshot | undefined => undefined,
        (snapshot, update) => {
          const next = applyLabServantUpdate(snapshot, update);
          const feed: LabServantFeed | undefined =
            next === undefined
              ? undefined
              : { snapshot: next, finished: update._tag === "jobFinished" ? update.job : null };
          return [next, feed === undefined ? [] : [feed]] as const;
        },
      ),
    ),
});

const labservantLive = Atom.family((environmentId: EnvironmentId) =>
  Atom.mapResult(labservantFeed({ environmentId, input: {} }), (feed) => feed.snapshot),
);

/** @public The page and panel (T8, T9) build on it. A job step's or dev stack's output as text (the last 64 KB); subscribe only while shown. */
export const labservantOutput = createEnvironmentSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:labservant:output",
  idleTtlMs: 0,
  subscribe: (input: LabServantOutputTarget) =>
    subscribe(LABSERVANT_WS_METHODS.subscribeOutput, input).pipe(
      Stream.mapAccum(
        () => "",
        (text, event) => {
          const next =
            event._tag === "replay" ? event.text : (text + event.text).slice(-OUTPUT_LIMIT);
          return [next, [next]] as const;
        },
      ),
    ),
});

/** @public The page and panel (T8, T9) build on it. Every LabServant action; gate controls with `labservantAct.permissionAtom(environmentId)`. */
export const labservantAct = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:labservant:act",
  tag: LABSERVANT_WS_METHODS.act,
});

/** @public The page and panel (T8, T9) build on it. LabServant reads (logs, Git details, clients, …); a guarded RPC, so a command, not a query. */
export const labservantRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:labservant:read",
  tag: LABSERVANT_WS_METHODS.read,
});

/** @public The page (T8) builds on it. The connected environments whose server has LabServant on. */
export function useLabServantEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  const connectedIds = useConnectedEnvironmentIds();
  const configs = useServerConfigs();
  return connectedIds.filter((id) => configs.get(id)?.settings.labservant.enabled === true);
}

/** The live snapshot, or null while LabServant is off on that server or still loading. */
export function useLabServantSnapshot(environmentId: EnvironmentId | null) {
  const configs = useServerConfigs();
  const enabled =
    environmentId !== null && configs.get(environmentId)?.settings.labservant.enabled === true;
  return useEnvironmentQuery(
    enabled && environmentId !== null ? labservantLive(environmentId) : null,
  );
}

const labservantTargets = Atom.family((key: string) => {
  const [environmentId, workspaceRoot] = JSON.parse(key) as [EnvironmentId, string];
  return labservantTargetAtom(labservantLive(environmentId), workspaceRoot);
});
const NO_TARGET = Atom.make<string | null>(null).pipe(Atom.keepAlive);

/**
 * @public The panel (T9) builds on it. The LabServant target of a thread's project folder. Reads
 * only the derived target, so ChatView doesn't re-render on every LabServant update.
 */
export function useLabServantTargetForProject(
  environmentId: EnvironmentId | null,
  workspaceRoot: string | null,
): LabServantEnvironmentSectionsProps["target"] | null {
  const configs = useServerConfigs();
  const enabled =
    environmentId !== null && configs.get(environmentId)?.settings.labservant.enabled === true;
  return useAtomValue(
    enabled && workspaceRoot !== null
      ? labservantTargets(JSON.stringify([environmentId, workspaceRoot]))
      : NO_TARGET,
  );
}

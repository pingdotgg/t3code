import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request } from "../rpc/client.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import { createEnvironmentQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { threadFamilyRowsMissingFromShell } from "./threadFamilies.ts";
import { isSubagentShellActive, normalizeSubagentStatus } from "./threadSubagents.ts";

const EMPTY_FAMILY: OrchestrationV2ThreadFamily = { snapshotSequence: 0, threads: [] };
/** Nothing announces a change on an environment this app is not connected to. */
const LINKED_READ_INTERVAL_MS = 10_000;

interface LinkedFamilyQuery {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The thread here whose task it is; its record of the task says when to read again. */
  readonly parentThreadId: ThreadId;
}

interface RemoteTaskState {
  /** Changes whenever a task on that thread starts or ends. */
  readonly signature: string;
  readonly active: boolean;
}

/**
 * A thread's descendant shells, plus those of its tasks on linked environments. Without a connection
 * there they are read through the link: a subscription would count as a viewer. Family rows are
 * not mounted, since that rebuilds every list of that environment.
 */
export function createSubagentOverviewShellsAtom<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, ER>,
  input: {
    readonly subagentsSourceAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<{ readonly subagents: ReadonlyArray<OrchestrationV2Subagent> } | null>;
    readonly descendantSubagentsAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<ReadonlyArray<OrchestrationV2ThreadShell>>;
    readonly connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
    readonly shellStateAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentShellState, "removedAt">>;
    readonly threadFamilyAtom: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>;
  },
) {
  const remoteTasksAtom = Atom.family((parentKey: string) => {
    const sourceAtom = input.subagentsSourceAtom(parseThreadKey(parentKey));
    return Atom.make((get): ReadonlyMap<string, RemoteTaskState> => {
      const tasks = new Map<string, RemoteTaskState>();
      for (const { id, remoteChild, status } of get(sourceAtom)?.subagents ?? []) {
        if (remoteChild === undefined) continue;
        const key = threadKey(remoteChild);
        const previous = tasks.get(key);
        tasks.set(key, {
          signature: `${previous?.signature ?? ""}${id}:${status};`,
          active:
            previous?.active === true ||
            isOrchestrationV2WorkActive(normalizeSubagentStatus(status)),
        });
      }
      return tasks;
    }).pipe(Atom.withLabel(`environment-subagent-remote-tasks:${parentKey}`));
  });
  const remoteKeysAtom = Atom.family((parentKey: string) =>
    Atom.make((get): ReadonlyArray<string> => [...get(remoteTasksAtom(parentKey)).keys()]).pipe(
      Atom.withEquality(arrayElementsEqual<string>),
    ),
  );
  const removedAtAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.shellStateAtom(environmentId)).removedAt),
  );

  const linkedFamilyAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:thread-family",
    idleTtlMs: 60_000,
    execute: Effect.fn("SubagentOverviewShells.readLinkedFamily")(function* (
      query: LinkedFamilyQuery,
    ) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(session)) return EMPTY_FAMILY;
      const config = yield* session.value.initialConfig;
      if (config.environment.capabilities.linkThreadFamily !== true) return EMPTY_FAMILY;
      return yield* request(WS_METHODS.peerLinksThreadFamily, {
        environmentId: query.environmentId,
        threadId: query.threadId,
      });
    }),
    refreshTrigger: (
      target: { readonly environmentId: EnvironmentId; readonly input: LinkedFamilyQuery },
      family: Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>,
    ) => {
      const parentKey = threadKey({
        environmentId: target.environmentId,
        threadId: target.input.parentThreadId,
      });
      const taskAtom = Atom.make(
        (get): RemoteTaskState | null =>
          get(remoteTasksAtom(parentKey)).get(threadKey(target.input)) ?? null,
      ).pipe(
        Atom.withEquality<RemoteTaskState | null>(
          (left, right) => left?.signature === right?.signature,
        ),
      );
      let reads = 0;
      return Atom.make((get): string => {
        const task = get(taskAtom);
        const threads = selectEnvironmentQueryData(get(family))?.threads ?? [];
        if (task?.active === true || threads.some(isSubagentShellActive)) {
          // oxlint-disable-next-line effecttsgo/global-timers -- An atom's own timer, outside an Effect runtime.
          const timer = setTimeout(() => {
            reads += 1;
            get.refreshSelf();
          }, LINKED_READ_INTERVAL_MS);
          get.addFinalizer(() => clearTimeout(timer));
        }
        return `${task?.signature ?? ""}${reads}`;
      });
    },
  });

  const overviewShellsAtom = Atom.family((parentKey: string) => {
    const parent = parseThreadKey(parentKey);
    return Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      const own = get(input.descendantSubagentsAtom(parent));
      const linked = get(remoteKeysAtom(parentKey)).flatMap((remoteKey) => {
        const remote = parseThreadKey(remoteKey);
        if (get(input.connectionPhaseAtom(remote.environmentId)) !== "connected") {
          const read = selectEnvironmentQueryData(
            get(
              linkedFamilyAtom({
                environmentId: parent.environmentId,
                input: { ...remote, parentThreadId: parent.threadId },
              }),
            ),
          );
          if (read !== null && read.threads.length > 0) return read.threads;
        }
        const live = get(input.descendantSubagentsAtom(remote));
        const family = selectEnvironmentQueryData(
          get(input.threadFamilyAtom(remote.environmentId, remote.threadId)),
        );
        if (family === null) return live;
        const removedAt = get(removedAtAtom(remote.environmentId));
        return [
          ...live,
          ...threadFamilyRowsMissingFromShell({
            shellThreads: live,
            families: [family],
            removedAt,
          }),
        ];
      });
      return linked.length === 0 ? own : [...own, ...linked];
    }).pipe(
      Atom.withEquality(arrayElementsEqual<OrchestrationV2ThreadShell>),
      Atom.withLabel(`environment-subagent-overview-shells:${parentKey}`),
    );
  });
  return (ref: ScopedThreadRef) => overviewShellsAtom(threadKey(ref));
}

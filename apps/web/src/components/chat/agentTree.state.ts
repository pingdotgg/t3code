import { useAtomValue } from "@effect/atom-react";
import {
  arrayElementsEqual,
  parseThreadKey,
  threadKey,
} from "@t3tools/client-runtime/state/entities";
import type { OrchestrationV2ThreadShell, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentThreadShells } from "../../state/threads";
import { selectAgentTreeKept } from "./agentTree.logic";

/**
 * The top of the thread's subagent tree, then every other thread that spawned subagents, so the
 * tree loads the details of those threads only.
 */
export function selectAgentTreeSpawners(
  threadId: ThreadId,
  threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "lineage">>,
): ReadonlyArray<ThreadId> {
  const parents = new Map<ThreadId, ThreadId>();
  for (const { id, lineage } of threads) {
    if (lineage.relationshipToParent === "subagent" && lineage.parentThreadId !== null) {
      parents.set(id, lineage.parentThreadId);
    }
  }
  const climbed = new Set<ThreadId>([threadId]);
  let root = threadId;
  for (let next = parents.get(root); next && !climbed.has(next); next = parents.get(root)) {
    climbed.add(next);
    root = next;
  }
  return [...new Set([root, ...parents.values()])];
}

const agentTreeSpawnersAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  let previous: ReadonlyArray<ThreadId> = [];
  return Atom.make((get) => {
    const next = selectAgentTreeSpawners(
      ref.threadId,
      get(environmentThreadShells.environmentThreadsAtom(ref.environmentId)),
    );
    if (!arrayElementsEqual(previous, next)) previous = next;
    return previous;
  }).pipe(Atom.withLabel(`web-agent-tree-spawners:${key}`));
});

export function useAgentTreeSpawners(ref: ScopedThreadRef): ReadonlyArray<ThreadId> {
  return useAtomValue(agentTreeSpawnersAtomFamily(threadKey(ref)));
}

const agentTreeKeptAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  let previous: ReadonlyArray<ThreadId> = [];
  return Atom.make((get) => {
    const next = selectAgentTreeKept(
      ref.threadId,
      get(environmentThreadShells.environmentThreadsAtom(ref.environmentId)),
    );
    if (!arrayElementsEqual(previous, next)) previous = next;
    return previous;
  }).pipe(Atom.withLabel(`web-agent-tree-kept:${key}`));
});

export function useAgentTreeKept(ref: ScopedThreadRef): ReadonlyArray<ThreadId> {
  return useAtomValue(agentTreeKeptAtomFamily(threadKey(ref)));
}

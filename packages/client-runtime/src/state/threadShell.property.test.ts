import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { isListedThreadLineage } from "@t3tools/contracts";

import { threadKey } from "./entities.ts";
import { resolveListedAncestorThreadRef, type ListedAncestorThread } from "./threadShell.ts";

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function referenceResolveListedAncestor(
  ref: ScopedThreadRef,
  threads: readonly ListedAncestorThread[],
): ScopedThreadRef {
  const findThread = (target: ScopedThreadRef) =>
    threads.find((t) => t.id === target.threadId && t.environmentId === target.environmentId);
  const visited = new Set<string>();
  let current = ref;
  let thread = findThread(current);
  while (thread !== undefined) {
    let parent: ScopedThreadRef;
    if (!isListedThreadLineage(thread.lineage)) {
      if (thread.lineage.parentThreadId === null) return ref;
      parent = { environmentId: thread.environmentId, threadId: thread.lineage.parentThreadId };
    } else if (thread.delegatedFrom != null) {
      parent = {
        environmentId: thread.delegatedFrom.environmentId,
        threadId: thread.delegatedFrom.threadId,
      };
      if (findThread(parent)?.archivedAt !== null) return current;
    } else {
      return current;
    }
    if (visited.has(threadKey(current))) return ref;
    visited.add(threadKey(current));
    current = parent;
    thread = findThread(current);
  }
  return ref;
}

describe("resolveListedAncestorThreadRef property tests", () => {
  it("matches naive O(N) reference across random DAGs, delegated chains, archived parents, and cycles", () => {
    const envs = ["env-a" as EnvironmentId, "env-b" as EnvironmentId];

    for (let seed = 1; seed <= 120; seed += 1) {
      const rand = makeRng(seed * 104729);
      const count = 1 + Math.floor(rand() * 25);
      const threads: Array<ListedAncestorThread> = [];

      for (let i = 0; i < count; i += 1) {
        const environmentId = envs[Math.floor(rand() * envs.length)]!;
        const id = `t-${i}` as ThreadId;
        const archivedAt = rand() < 0.2 ? "2026-11-28T00:00:00.000Z" : null;
        const kindRoll = rand();

        if (kindRoll < 0.35) {
          // Root / listed thread (optionally delegated from another thread)
          const delegated =
            rand() < 0.35
              ? {
                  environmentId: envs[Math.floor(rand() * envs.length)]!,
                  threadId: `t-${Math.floor(rand() * count)}` as ThreadId,
                }
              : undefined;
          threads.push({
            id,
            environmentId,
            archivedAt,
            delegatedFrom: delegated as ListedAncestorThread["delegatedFrom"],
            lineage: {
              relationshipToParent: null,
              parentThreadId: null,
              rootThreadId: id,
            },
          });
        } else {
          // Subagent or side-chat thread (intentionally allowing cycles, self-loops, missing parents)
          const parentIdx = Math.floor(rand() * (count + 2));
          const parentThreadId = parentIdx >= count ? null : (`t-${parentIdx}` as ThreadId);
          threads.push({
            id,
            environmentId,
            archivedAt,
            delegatedFrom: undefined,
            lineage: {
              relationshipToParent: kindRoll < 0.7 ? "subagent" : "side_chat",
              parentThreadId,
              rootThreadId: id,
            } as ListedAncestorThread["lineage"],
          });
        }
      }

      const byKey = new Map<string, ListedAncestorThread>();
      for (const thread of threads) {
        const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
        if (!byKey.has(key)) byKey.set(key, thread);
      }

      for (const thread of threads) {
        const ref: ScopedThreadRef = { environmentId: thread.environmentId, threadId: thread.id };
        const expected = referenceResolveListedAncestor(ref, threads);
        const fromArray = resolveListedAncestorThreadRef(ref, threads);
        const fromMap = resolveListedAncestorThreadRef(ref, byKey);

        expect(fromArray).toEqual(expected);
        expect(fromMap).toEqual(expected);
      }
    }
  });

  it("terminates immediately and returns self on adversarial self-loops and multi-node cycles", () => {
    const env = "env-cycle" as EnvironmentId;
    const cycle: Array<ListedAncestorThread> = [
      {
        id: "self" as ThreadId,
        environmentId: env,
        archivedAt: null,
        delegatedFrom: undefined,
        lineage: {
          relationshipToParent: "subagent",
          parentThreadId: "self" as ThreadId,
          rootThreadId: "self" as ThreadId,
        } as ListedAncestorThread["lineage"],
      },
      {
        id: "a" as ThreadId,
        environmentId: env,
        archivedAt: null,
        delegatedFrom: undefined,
        lineage: {
          relationshipToParent: "subagent",
          parentThreadId: "b" as ThreadId,
          rootThreadId: "a" as ThreadId,
        } as ListedAncestorThread["lineage"],
      },
      {
        id: "b" as ThreadId,
        environmentId: env,
        archivedAt: null,
        delegatedFrom: undefined,
        lineage: {
          relationshipToParent: "subagent",
          parentThreadId: "c" as ThreadId,
          rootThreadId: "a" as ThreadId,
        } as ListedAncestorThread["lineage"],
      },
      {
        id: "c" as ThreadId,
        environmentId: env,
        archivedAt: null,
        delegatedFrom: undefined,
        lineage: {
          relationshipToParent: "subagent",
          parentThreadId: "a" as ThreadId,
          rootThreadId: "a" as ThreadId,
        } as ListedAncestorThread["lineage"],
      },
    ];

    for (const id of ["self", "a", "b", "c"] as const) {
      const ref: ScopedThreadRef = { environmentId: env, threadId: id as ThreadId };
      expect(resolveListedAncestorThreadRef(ref, cycle)).toEqual(ref);
    }
  });
});

import type { AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";

interface HeldUnit {
  readonly unit: string;
  readonly pid: number;
}

/** The processes in `parents` (pid to parent pid) with no path up to a root. */
export function pidsOutsideTree(
  parents: ReadonlyMap<number, number>,
  isRoot: (pid: number, parent: number) => boolean,
): ReadonlyArray<number> {
  const inTree = new Map<number, boolean>();
  for (const start of parents.keys()) {
    const chain: Array<number> = [];
    let current = start;
    while (!inTree.has(current)) {
      const parent = parents.get(current);
      const root = parent !== undefined && isRoot(current, parent);
      inTree.set(current, root);
      if (parent === undefined || root) break;
      chain.push(current);
      current = parent;
    }
    const reaches = inTree.get(current) === true;
    for (const pid of chain) inTree.set(pid, reaches);
  }
  return [...parents.keys()].filter((pid) => inTree.get(pid) !== true);
}

/**
 * Finds the thread of each job an agent left running in a unit T3 stops with the agent: a systemd
 * scope on Linux, a job object on Windows.
 */
export function makeDetachedJobs(host: {
  /** The held unit that serves only this thread. */
  readonly ownUnit: (threadId: string) => HeldUnit | undefined;
  /** Live processes outside the agent's tree, or undefined once the agent has left the unit. */
  readonly detachedPids: (held: HeldUnit) => Effect.Effect<ReadonlyArray<number> | undefined>;
  /** The T3CODE_THREAD_ID a process was started with. */
  readonly readThread: (pid: number) => Effect.Effect<string | undefined>;
}) {
  /** Running agents no single thread owns. `users` are the threads whose jobs carry no thread id. */
  const shared = new Map<
    string,
    { readonly held: HeldUnit; readonly users: Set<{ readonly threadId: string }> }
  >();
  const hasDetachedJob: AgentScopeShape["hasDetachedJob"] = Effect.fn("AgentScope.hasDetachedJob")(
    function* (threadIds) {
      const sharing = new Set<string>();
      for (const threadId of threadIds) {
        const own = host.ownUnit(threadId);
        const detached = own === undefined ? undefined : yield* host.detachedPids(own);
        if (detached === undefined) sharing.add(threadId);
        else if (detached.length > 0) return true;
      }
      if (sharing.size === 0) return false;
      for (const { held, users } of shared.values()) {
        const usedByThread = [...users].some(({ threadId }) => sharing.has(threadId));
        if (users.size > 0 && !usedByThread) continue;
        const detached = (yield* host.detachedPids(held)) ?? [];
        if (usedByThread && detached.length > 0) return true;
        for (const job of detached) {
          const threadId = yield* host.readThread(job);
          if (threadId !== undefined && sharing.has(threadId)) return true;
        }
      }
      return false;
    },
  );
  const share: AgentScopeShape["share"] = (unit, threadId) => {
    const user = { threadId };
    const users = shared.get(unit)?.users;
    users?.add(user);
    return () => {
      users?.delete(user);
    };
  };
  return {
    hasDetachedJob,
    share,
    holdShared: (held: HeldUnit) => void shared.set(held.unit, { held, users: new Set() }),
    forget: (unit: string) => void shared.delete(unit),
  };
}

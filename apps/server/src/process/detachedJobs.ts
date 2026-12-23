import type { AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";

export interface ProcessStat {
  readonly parent: number;
  /** A zombie or dead process holds a pid but runs nothing. */
  readonly running: boolean;
}

/** Reads `/proc/<pid>/stat`, whose command field can hold spaces and parentheses. */
export function parseProcessStat(raw: string): ProcessStat | undefined {
  const [state, parent] = raw
    .slice(raw.lastIndexOf(")") + 1)
    .trim()
    .split(" ");
  const parentPid = Number(parent);
  if (state === undefined || !Number.isInteger(parentPid)) return undefined;
  return { parent: parentPid, running: state !== "Z" && state !== "X" };
}

/** The parents `stats` cannot follow yet: read them and ask again until none is left. */
export function unreadAncestors(
  stats: ReadonlyMap<number, ProcessStat | undefined>,
  roots: ReadonlySet<number>,
): ReadonlyArray<number> {
  const unread = new Set<number>();
  for (const stat of stats.values()) {
    if (stat !== undefined && stat.parent > 1 && !roots.has(stat.parent) && !stats.has(stat.parent))
      unread.add(stat.parent);
  }
  return [...unread];
}

/**
 * The running processes among `pids` whose parents no longer lead to a root. Roots are the
 * agent and what T3 started beside it, such as a gateway MCP command. `stats` also holds
 * ancestors outside the unit: a browser moves its main process to a scope of its own.
 */
export function detachedPids(
  pids: ReadonlyArray<number>,
  stats: ReadonlyMap<number, ProcessStat | undefined>,
  roots: ReadonlySet<number>,
): ReadonlyArray<number> {
  const attached = new Map<number, boolean>([...roots].map((root) => [root, true]));
  const isAttached = (pid: number): boolean => {
    const chain: Array<number> = [];
    let current = pid;
    while (!attached.has(current)) {
      chain.push(current);
      // Marked before the walk goes on, so a reused pid cannot close a loop.
      attached.set(current, false);
      const parent = stats.get(current)?.parent;
      if (parent === undefined || parent <= 1) break;
      current = parent;
    }
    const result = attached.get(current) === true;
    for (const link of chain) attached.set(link, result);
    return result;
  };
  return pids.filter(
    (pid) => !roots.has(pid) && stats.get(pid)?.running === true && !isAttached(pid),
  );
}

/**
 * Crashpad starts its handler with a double fork, so a browser an agent's tool still has open
 * leaves one outside the agent's tree. It serves that browser and is no job of the agent's.
 */
export const isCrashHandler = (commandLine: string): boolean =>
  /crashpad_handler$/.test(commandLine.split("\0", 1)[0] ?? "");

interface HeldAgent {
  readonly unit: string;
  readonly pid: number;
}

/**
 * Answers `hasDetachedJob` for a host that stops a unit with its agent: a systemd scope on
 * Linux, a job object on Windows.
 */
export function makeDetachedJobQuery(host: {
  /** The held unit that serves only this thread. */
  readonly ownAgent: (threadId: string) => HeldAgent | undefined;
  /** The unit's detached jobs, or undefined once its agent has left it. */
  readonly detachedJobs: (held: HeldAgent) => Effect.Effect<ReadonlyArray<number> | undefined>;
  /** The T3CODE_THREAD_ID a process was started with. */
  readonly readThread: (pid: number) => Effect.Effect<string | undefined>;
}) {
  /** The agent of each running unit no thread owns, until `forget`. */
  const sharedAgents = new Map<string, number>();
  const sharingThreads = new Map<string, Set<{ readonly threadId: string }>>();
  const hasDetachedJob: AgentScopeShape["hasDetachedJob"] = Effect.fn("AgentScope.hasDetachedJob")(
    function* (owner) {
      if ("unit" in owner) {
        const pid = sharedAgents.get(owner.unit);
        if (pid === undefined) return false;
        return ((yield* host.detachedJobs({ unit: owner.unit, pid })) ?? []).length > 0;
      }
      for (const threadId of owner.threadIds) {
        const own = host.ownAgent(threadId);
        if (own !== undefined && ((yield* host.detachedJobs(own)) ?? []).length > 0) return true;
      }
      for (const [unit, pid] of sharedAgents) {
        const jobs = yield* host.detachedJobs({ unit, pid });
        // The agent left without a stop: nothing more can be asked of its unit.
        if (jobs === undefined) {
          sharedAgents.delete(unit);
          continue;
        }
        if (jobs.length === 0) continue;
        const sharers = sharingThreads.get(unit) ?? [];
        if ([...sharers].some(({ threadId }) => owner.threadIds.has(threadId))) return true;
        for (const job of jobs) {
          const threadId = yield* host.readThread(job);
          if (threadId !== undefined && owner.threadIds.has(threadId)) return true;
        }
      }
      return false;
    },
  );
  const share: AgentScopeShape["share"] = (unit, threadId) => {
    const sharer = { threadId };
    const sharers = sharingThreads.get(unit) ?? new Set();
    sharingThreads.set(unit, sharers.add(sharer));
    return () => {
      sharers.delete(sharer);
    };
  };
  return {
    hasDetachedJob,
    share,
    holdShared: (held: HeldAgent) => void sharedAgents.set(held.unit, held.pid),
    forget: (unit: string) => {
      sharedAgents.delete(unit);
      sharingThreads.delete(unit);
    },
  };
}

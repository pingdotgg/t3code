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
  agentPid: number,
): ReadonlyArray<number> {
  const unread = new Set<number>();
  for (const stat of stats.values()) {
    if (
      stat !== undefined &&
      stat.parent > 1 &&
      stat.parent !== agentPid &&
      !stats.has(stat.parent)
    )
      unread.add(stat.parent);
  }
  return [...unread];
}

/**
 * The scope's running processes whose parents no longer lead to the agent. `stats` also holds
 * ancestors outside the scope: a browser moves its main process to a scope of its own and
 * leaves its children behind, still the agent's descendants.
 */
export function detachedPids(
  scopePids: ReadonlyArray<number>,
  stats: ReadonlyMap<number, ProcessStat | undefined>,
  agentPid: number,
): ReadonlyArray<number> {
  const attached = new Map<number, boolean>([[agentPid, true]]);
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
  return scopePids.filter(
    (pid) => pid !== agentPid && stats.get(pid)?.running === true && !isAttached(pid),
  );
}

/**
 * Crashpad starts its handler with a double fork, so a browser an agent's tool still has open
 * leaves one outside the agent's tree. It serves that browser and is no job of the agent's.
 */
export const isCrashHandler = (commandLine: string): boolean =>
  /crashpad_handler$/.test(commandLine.split("\0", 1)[0] ?? "");

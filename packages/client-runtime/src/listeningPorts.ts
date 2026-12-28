// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import type { ListeningPortEntry } from "@t3tools/contracts/listeningPorts";
import { msg } from "gt-i18n";

export type PortContext = Pick<ListeningPortEntry, "threadId" | "projectId" | "worktreePath">;

export function listeningPortUrl(port: number) {
  return `http://localhost:${port}`;
}

export function portLabel(entry: ListeningPortEntry) {
  const folder = (entry.worktreePath ?? entry.cwd)?.split(/[\\/]/).filter(Boolean).at(-1);
  return [folder, `PID ${entry.pid}`].filter(Boolean).join(" · ");
}

export function groupListeningPorts(
  entries: readonly ListeningPortEntry[],
  context?: PortContext | null,
) {
  const groups = [
    { title: msg("Current thread or worktree"), entries: [] as ListeningPortEntry[] },
    { title: msg("Project"), entries: [] as ListeningPortEntry[] },
    { title: msg("Other dev servers"), entries: [] as ListeningPortEntry[] },
  ] as const;
  for (const entry of [...entries].sort((a, b) => a.port - b.port || a.pid - b.pid)) {
    const current =
      (context?.threadId && entry.threadId === context.threadId) ||
      (context?.worktreePath && entry.worktreePath === context.worktreePath);
    const project = context?.projectId ? entry.projectId === context.projectId : !!entry.projectId;
    groups[current ? 0 : project ? 1 : 2].entries.push(entry);
  }
  return groups.filter((group) => group.entries.length > 0);
}

export interface ListeningProcess {
  readonly primary: ListeningPortEntry;
  readonly ports: ListeningPortEntry[];
}

// A stop affects the whole process. Group before searching so even a port-specific
// search shows every listener that would close, in the closest matching context.
export function groupListeningProcesses(
  entries: readonly ListeningPortEntry[],
  context: PortContext | null | undefined,
  search = "",
) {
  const query = search.trim().toLowerCase();
  const seen = new Map<string, ListeningProcess>();
  const groups = groupListeningPorts(entries, context).map(({ title, entries }) => {
    const processes: ListeningProcess[] = [];
    for (const entry of entries) {
      const id = JSON.stringify([entry.pid, entry.startedAt, entry.processName]);
      let process = seen.get(id);
      if (!process) {
        process = { primary: entry, ports: [] };
        processes.push(process);
        seen.set(id, process);
      }
      process.ports.push(entry);
    }
    return { title, processes };
  });
  for (const group of groups) {
    group.processes = group.processes.filter(({ ports }) => {
      ports.sort((a, b) => a.port - b.port);
      return (
        !query ||
        ports.some((entry) =>
          [
            entry.processName,
            "PID " + entry.pid,
            entry.cwd,
            entry.worktreePath,
            entry.host,
            listeningPortUrl(entry.port),
          ].some((value) => value?.toLowerCase().includes(query)),
        )
      );
    });
  }
  return groups.filter((group) => group.processes.length > 0);
}

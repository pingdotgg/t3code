import type {
  HostMonitorMetricTriplet,
  HostMonitorMode,
  HostMonitorProcess,
  HostMonitorSnapshot,
} from "@t3tools/contracts";

export type ProcessSortBy = "cpu" | "memory" | "uptime" | "pid" | "name";
export type SortDirection = "asc" | "desc";

/** `cpu` is `null` until the server has two samples of the process. */
export interface ProcessMetrics {
  readonly cpu: number | null;
  readonly rss: number;
}

export interface ProcessNode {
  readonly key: string;
  readonly process: HostMonitorProcess;
  readonly self: ProcessMetrics;
  readonly subtree: ProcessMetrics;
  readonly descendantCount: number;
  readonly children: ReadonlyArray<ProcessNode>;
}

export interface ProcessRow {
  readonly key: string;
  readonly process: HostMonitorProcess;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly isTarget: boolean;
  /** Descendants folded into this row's numbers, or 0 when the row shows only itself. */
  readonly rolledUpCount: number;
  readonly metrics: ProcessMetrics;
}

export interface ProcessListOptions {
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
  readonly searchQuery: string;
}

export interface FocusedTreeOptions {
  readonly targetKey: string;
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
  readonly collapsedKeys: ReadonlySet<string>;
}

export interface FocusedProcessTree {
  readonly rows: ReadonlyArray<ProcessRow>;
  readonly target: ProcessNode | null;
  readonly totalCount: number;
}

export function metricValue(
  triplet: HostMonitorMetricTriplet | null | undefined,
  mode: HostMonitorMode,
): number | null {
  return triplet?.[mode] ?? null;
}

export interface CommandDisplay {
  readonly program: string;
  readonly args: string;
}

function pathBasename(path: string): string {
  return path.split("/").findLast((segment) => segment.length > 0) ?? path;
}

function basenameSegmentStart(path: string): number {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end -= 1;
  return path.lastIndexOf("/", end - 1) + 1;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function matchesComm(basename: string, comm: string, commTruncated: boolean): boolean {
  if (comm === "") return false;
  if (basename === comm) return true;
  // Linux /proc/<pid>/stat truncates comm to 15 UTF-8 bytes.
  return commTruncated && basename.startsWith(comm);
}

function stopsPathScan(token: string): boolean {
  return (
    token.startsWith("/") ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    token.includes("://") ||
    (token.startsWith("-") && token.length > 1) ||
    (token.includes("=") && !token.includes("/"))
  );
}

/** The executable's basename and its arguments, read from the command line when it has one. */
export function splitCommandDisplay(command: string, fallbackName: string): CommandDisplay {
  const trimmed = command.trim();
  if (trimmed === "") return { program: fallbackName, args: "" };
  const trimmedComm = fallbackName.trim();
  if (trimmedComm !== "" && trimmed === trimmedComm) return { program: trimmed, args: "" };
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close > 0) {
      return { program: trimmed.slice(0, close + 1), args: trimmed.slice(close + 1).trim() };
    }
  }

  // Keep raw fallbackName (including any trailing space) so a 15-byte Linux comm like
  // "My Application " still requires the space and following word in the executable basename.
  const comm = trimmedComm === "" ? "" : fallbackName;
  const commTruncated = comm !== "" && utf8ByteLength(comm) === 15;
  const firstMatch = /^\S+/.exec(trimmed)!;
  const firstToken = firstMatch[0];

  if (!firstToken.includes("/")) {
    if (comm !== "" && trimmed.startsWith(comm)) {
      if (/\s/.test(trimmed[comm.length]!)) {
        return { program: comm.trimEnd(), args: trimmed.slice(comm.length).trim() };
      }
      if (commTruncated) {
        const restSpace = trimmed.slice(comm.length).search(/\s/);
        const end = restSpace === -1 ? trimmed.length : comm.length + restSpace;
        return { program: trimmed.slice(0, end), args: trimmed.slice(end).trim() };
      }
    }
    return { program: firstToken, args: trimmed.slice(firstToken.length).trim() };
  }

  let matchedSegmentStart = -1;
  let matchedEnd: number | null = null;
  let tokenIndex = 0;
  for (const match of trimmed.matchAll(/\S+/g)) {
    const token = match[0];
    const end = match.index + token.length;
    if (tokenIndex > 0 && stopsPathScan(token)) break;
    const candidate = trimmed.slice(0, end);
    const segmentStart = basenameSegmentStart(candidate);
    if (
      segmentStart > matchedSegmentStart &&
      matchesComm(pathBasename(candidate), comm, commTruncated)
    ) {
      matchedSegmentStart = segmentStart;
      matchedEnd = end;
    }
    tokenIndex += 1;
  }

  const end = matchedEnd ?? firstToken.length;
  return {
    program: pathBasename(trimmed.slice(0, end)),
    args: trimmed.slice(end).trim(),
  };
}

function processRowKey(process: Pick<HostMonitorProcess, "pid" | "startTimeTicks">) {
  return `${process.pid}:${process.startTimeTicks}`;
}

interface MutableNode {
  readonly key: string;
  readonly process: HostMonitorProcess;
  readonly self: ProcessMetrics;
  subtree: ProcessMetrics;
  descendantCount: number;
  readonly children: MutableNode[];
}

/** Parents for each pid; a pid cycle is cut at its smallest pid, which becomes a root. */
function resolveParents(processes: ReadonlyArray<HostMonitorProcess>): Map<number, number | null> {
  const byPid = new Set(processes.map((process) => process.pid));
  const parent = new Map<number, number | null>();
  for (const process of processes) {
    parent.set(
      process.pid,
      process.ppid !== process.pid && byPid.has(process.ppid) ? process.ppid : null,
    );
  }
  const pids = [...parent.keys()].toSorted((left, right) => left - right);
  for (const start of pids) {
    const seen = new Set<number>();
    let current = parent.get(start) ?? null;
    while (current !== null && !seen.has(current)) {
      if (current === start) {
        parent.set(start, null);
        break;
      }
      seen.add(current);
      current = parent.get(current) ?? null;
    }
  }
  return parent;
}

function addMetrics(left: ProcessMetrics, right: ProcessMetrics): ProcessMetrics {
  return {
    cpu: left.cpu === null ? right.cpu : right.cpu === null ? left.cpu : left.cpu + right.cpu,
    rss: left.rss + right.rss,
  };
}

/** A forest of processes by parent pid, with each subtree's totals computed bottom-up. */
export function buildProcessTree(
  processes: ReadonlyArray<HostMonitorProcess>,
  mode: HostMonitorMode,
): ReadonlyArray<ProcessNode> {
  const unique = new Map<number, HostMonitorProcess>();
  for (const process of processes) unique.set(process.pid, process);
  const list = [...unique.values()];
  const parents = resolveParents(list);
  const nodes = new Map<number, MutableNode>();
  for (const process of list) {
    const self: ProcessMetrics = {
      cpu: metricValue(process.cpuPercent, mode),
      rss: metricValue(process.rssBytes, mode) ?? 0,
    };
    nodes.set(process.pid, {
      key: processRowKey(process),
      process,
      self,
      subtree: self,
      descendantCount: 0,
      children: [],
    });
  }
  const roots: MutableNode[] = [];
  for (const node of nodes.values()) {
    const parentPid = parents.get(node.process.pid) ?? null;
    const parent = parentPid === null ? undefined : nodes.get(parentPid);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const postOrder: MutableNode[] = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    postOrder.push(node);
    stack.push(...node.children);
  }
  for (const node of postOrder.toReversed()) {
    for (const child of node.children) {
      node.subtree = addMetrics(node.subtree, child.subtree);
      node.descendantCount += 1 + child.descendantCount;
    }
  }
  return roots;
}

function compareNullableNumber(
  leftValue: number | null,
  rightValue: number | null,
  leftPid: number,
  rightPid: number,
  sign: number,
): number {
  // Unmeasured values go last in either direction.
  if (leftValue === rightValue) return leftPid - rightPid;
  if (leftValue === null) return 1;
  if (rightValue === null) return -1;
  return sign * (leftValue - rightValue);
}

function compareNodes(
  left: ProcessNode,
  right: ProcessNode,
  sortBy: ProcessSortBy,
  sortDir: SortDirection,
  useSubtree: boolean,
): number {
  const sign = sortDir === "asc" ? 1 : -1;
  if (sortBy === "pid") return sign * (left.process.pid - right.process.pid);
  if (sortBy === "name") {
    const byName =
      splitCommandDisplay(left.process.command, left.process.name).program.localeCompare(
        splitCommandDisplay(right.process.command, right.process.name).program,
      ) || left.process.command.localeCompare(right.process.command);
    return byName === 0 ? left.process.pid - right.process.pid : sign * byName;
  }
  if (sortBy === "uptime") {
    return compareNullableNumber(
      left.process.uptimeSeconds,
      right.process.uptimeSeconds,
      left.process.pid,
      right.process.pid,
      sign,
    );
  }
  const leftMetrics = useSubtree ? left.subtree : left.self;
  const rightMetrics = useSubtree ? right.subtree : right.self;
  return compareNullableNumber(
    sortBy === "cpu" ? leftMetrics.cpu : leftMetrics.rss,
    sortBy === "cpu" ? rightMetrics.cpu : rightMetrics.rss,
    left.process.pid,
    right.process.pid,
    sign,
  );
}

function matchesQuery(process: HostMonitorProcess, query: string): boolean {
  return (
    process.name.toLowerCase().includes(query) ||
    process.command.toLowerCase().includes(query) ||
    (process.user?.toLowerCase().includes(query) ?? false) ||
    String(process.pid).includes(query)
  );
}

/** Flat process rows sorted by each process's own metrics and filtered by search query. */
export function flattenProcessList(
  forest: ReadonlyArray<ProcessNode>,
  options: ProcessListOptions,
): ReadonlyArray<ProcessRow> {
  const query = options.searchQuery.trim().toLowerCase();
  const all: ProcessNode[] = [];
  const stack = [...forest];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (query === "" || matchesQuery(node.process, query)) all.push(node);
    stack.push(...node.children);
  }
  return all
    .toSorted((left, right) => compareNodes(left, right, options.sortBy, options.sortDir, false))
    .map((node) => ({
      key: node.key,
      process: node.process,
      depth: 0,
      hasChildren: false,
      expanded: false,
      isTarget: false,
      rolledUpCount: 0,
      metrics: node.self,
    }));
}

function findAncestorPath(
  nodes: ReadonlyArray<ProcessNode>,
  targetKey: string,
): ProcessNode[] | null {
  for (const node of nodes) {
    if (node.key === targetKey) return [node];
    const childPath = findAncestorPath(node.children, targetKey);
    if (childPath !== null) return [node, ...childPath];
  }
  return null;
}

/**
 * Single-process lineage tree: ancestors from root to target, the target itself, and its
 * descendants. Subtree totals and counts cover only nodes inside this focused tree.
 */
export function flattenFocusedProcessTree(
  forest: ReadonlyArray<ProcessNode>,
  options: FocusedTreeOptions,
): FocusedProcessTree {
  const path = findAncestorPath(forest, options.targetKey);
  if (path === null) return { rows: [], target: null, totalCount: 0 };

  const target = path.at(-1)!;
  let focusedRoot: ProcessNode = target;
  for (let index = path.length - 2; index >= 0; index -= 1) {
    const ancestor = path[index]!;
    focusedRoot = {
      key: ancestor.key,
      process: ancestor.process,
      self: ancestor.self,
      subtree: addMetrics(ancestor.self, focusedRoot.subtree),
      descendantCount: 1 + focusedRoot.descendantCount,
      children: [focusedRoot],
    };
  }

  const rows: ProcessRow[] = [];
  const walk = (node: ProcessNode, depth: number) => {
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && !options.collapsedKeys.has(node.key);
    const rolledUp = hasChildren && !expanded;
    rows.push({
      key: node.key,
      process: node.process,
      depth,
      hasChildren,
      expanded,
      isTarget: node.key === options.targetKey,
      rolledUpCount: rolledUp ? node.descendantCount : 0,
      metrics: rolledUp ? node.subtree : node.self,
    });
    if (!expanded) return;
    const sortedChildren = node.children.toSorted((left, right) =>
      compareNodes(left, right, options.sortBy, options.sortDir, true),
    );
    for (const child of sortedChildren) {
      walk(child, depth + 1);
    }
  };
  walk(focusedRoot, 0);
  return {
    rows,
    target,
    totalCount: 1 + focusedRoot.descendantCount,
  };
}

export function formatPercent(value: number | null, digits = 0): string {
  return value === null ? "–" : `${value.toFixed(digits)}%`;
}

export function formatDuration(totalSeconds: number | null): string {
  if (totalSeconds === null) return "–";
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

/** Levels at which a gauge turns warning, then error. */
export function pressureLevel(fraction: number | null): "normal" | "warning" | "critical" {
  if (fraction === null) return "normal";
  // Rounded like the shown percent, so a gauge reading 90% is never still yellow.
  const pct = Math.round(fraction * 100);
  if (pct >= 90) return "critical";
  if (pct >= 75) return "warning";
  return "normal";
}

export interface SnapshotReceipt {
  readonly version: number;
  readonly sampledAt: number;
  readonly receivedAt: number;
}

/** Keeps a snapshot's browser arrival time across `unchanged` polls and cloned objects. */
export function resolveSnapshotReceivedAt(
  previous: SnapshotReceipt | null,
  snapshot: Pick<HostMonitorSnapshot, "version" | "sampledAt">,
  observedAt: number,
): SnapshotReceipt {
  if (
    previous !== null &&
    previous.version === snapshot.version &&
    previous.sampledAt === snapshot.sampledAt
  ) {
    return previous;
  }
  return {
    version: snapshot.version,
    sampledAt: snapshot.sampledAt,
    receivedAt: observedAt,
  };
}

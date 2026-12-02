import type {
  HostMonitorMetricTriplet,
  HostMonitorMode,
  HostMonitorProcess,
  HostMonitorSnapshot,
} from "@t3tools/contracts";

export type ProcessViewMode = "tree" | "list";
export type ProcessSortBy = "cpu" | "memory" | "pid" | "name";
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
  /** Descendants folded into this row's numbers, or 0 when the row shows only itself. */
  readonly rolledUpCount: number;
  readonly metrics: ProcessMetrics;
}

export interface FlattenOptions {
  readonly viewMode: ProcessViewMode;
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly searchQuery: string;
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

/** The executable's basename and its arguments, read from the command line when it has one. */
export function splitCommandDisplay(command: string, fallbackName: string): CommandDisplay {
  const trimmed = command.trim();
  if (trimmed === "") return { program: fallbackName, args: "" };
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close > 0) {
      return { program: trimmed.slice(0, close + 1), args: trimmed.slice(close + 1).trim() };
    }
  }
  const match = /^(\S+)\s*([\s\S]*)$/.exec(trimmed)!;
  const firstToken = match[1]!;
  const program = firstToken.split("/").findLast((segment) => segment.length > 0) ?? firstToken;
  return { program, args: match[2]!.trim() };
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

function sortValue(metrics: ProcessMetrics, sortBy: "cpu" | "memory"): number | null {
  return sortBy === "cpu" ? metrics.cpu : metrics.rss;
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
  const leftValue = sortValue(useSubtree ? left.subtree : left.self, sortBy);
  const rightValue = sortValue(useSubtree ? right.subtree : right.self, sortBy);
  // Unmeasured values go last in either direction.
  if (leftValue === rightValue) return left.process.pid - right.process.pid;
  if (leftValue === null) return 1;
  if (rightValue === null) return -1;
  return sign * (leftValue - rightValue);
}

function matchesQuery(process: HostMonitorProcess, query: string): boolean {
  return (
    process.name.toLowerCase().includes(query) ||
    process.command.toLowerCase().includes(query) ||
    (process.user?.toLowerCase().includes(query) ?? false) ||
    String(process.pid).includes(query)
  );
}

/** The rows to draw, in order, for the current view, sort, collapsed rows, and search. */
export function flattenVisibleProcesses(
  forest: ReadonlyArray<ProcessNode>,
  options: FlattenOptions,
): ReadonlyArray<ProcessRow> {
  const query = options.searchQuery.trim().toLowerCase();
  const rows: ProcessRow[] = [];

  if (options.viewMode === "list") {
    const all: ProcessNode[] = [];
    const stack = [...forest];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (query === "" || matchesQuery(node.process, query)) all.push(node);
      stack.push(...node.children);
    }
    for (const node of all.toSorted((left, right) =>
      compareNodes(left, right, options.sortBy, options.sortDir, false),
    )) {
      rows.push({
        key: node.key,
        process: node.process,
        depth: 0,
        hasChildren: false,
        expanded: false,
        rolledUpCount: 0,
        metrics: node.self,
      });
    }
    return rows;
  }

  // With a search, keep each match and the ancestors leading to it.
  const visible = new Set<string>();
  if (query !== "") {
    const mark = (node: ProcessNode): boolean => {
      let keep = matchesQuery(node.process, query);
      for (const child of node.children) {
        if (mark(child)) keep = true;
      }
      if (keep) visible.add(node.key);
      return keep;
    };
    for (const root of forest) mark(root);
  }
  const sortNodes = (nodes: ReadonlyArray<ProcessNode>) =>
    nodes.toSorted((left, right) =>
      compareNodes(left, right, options.sortBy, options.sortDir, true),
    );
  const walk = (nodes: ReadonlyArray<ProcessNode>, depth: number) => {
    for (const node of sortNodes(nodes)) {
      if (query !== "" && !visible.has(node.key)) continue;
      const children =
        query === "" ? node.children : node.children.filter((child) => visible.has(child.key));
      const hasChildren = children.length > 0;
      const forcedOpen = query !== "" && hasChildren;
      const expanded = hasChildren && (forcedOpen || !options.collapsedKeys.has(node.key));
      const rolledUp = hasChildren && !expanded;
      rows.push({
        key: node.key,
        process: node.process,
        depth,
        hasChildren,
        expanded,
        rolledUpCount: rolledUp ? node.descendantCount : 0,
        metrics: rolledUp ? node.subtree : node.self,
      });
      if (expanded) walk(children, depth + 1);
    }
  };
  walk(forest, 0);
  return rows;
}

/** Init (`pid 1`) and a user `systemd` under it wrap every service, so collapsing them hides all. */
function isInitWrapper(node: ProcessNode, depth: number): boolean {
  const { pid, name } = node.process;
  if (depth === 0) return pid === 1 || name === "systemd" || name === "init";
  return depth === 1 && name === "systemd";
}

/** Rows that `Collapse all` folds: every row with children except the init wrappers. */
export function collectServiceCollapsibleKeys(
  forest: ReadonlyArray<ProcessNode>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  const stack = forest.map((node) => ({ node, depth: 0 }));
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (node.children.length > 0 && !isInitWrapper(node, depth)) keys.add(node.key);
    for (const child of node.children) stack.push({ node: child, depth: depth + 1 });
  }
  return keys;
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

/** Points for an area sparkline in a `width` by `height` box; values are clamped at 0. */
export function sparklinePath(
  values: ReadonlyArray<number | null>,
  width: number,
  height: number,
  maxValue: number,
): { readonly line: string; readonly area: string } | null {
  const points = values
    .map((value, index) => ({ value, index }))
    .filter((point): point is { value: number; index: number } => point.value !== null);
  if (points.length < 2 || maxValue <= 0) return null;
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const coords = points.map(({ value, index }) => {
    const x = index * step;
    const y = height - (Math.min(Math.max(value, 0), maxValue) / maxValue) * height;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const line = `M${coords.join("L")}`;
  const first = points[0]!.index * step;
  const last = points.at(-1)!.index * step;
  const area = `${line}L${last.toFixed(1)},${height}L${first.toFixed(1)},${height}Z`;
  return { line, area };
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

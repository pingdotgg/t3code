import type { ConnectionRouteKind } from "@t3tools/client-runtime/connection";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  HostResourcesSnapshot,
} from "@t3tools/contracts";

export const listSorts = [
  "ram",
  "net",
  "always",
  "seen",
  "threads",
  "name",
  "status",
  "cpu",
  "disk",
  "up",
] as const;
export type ListSort = (typeof listSorts)[number];
export const listGroups = ["type", "net", "always", "none"] as const;
export type ListGroup = (typeof listGroups)[number];

export type EnvironmentFamily = "server" | "mac" | "windows" | "linux" | "other";
/**
 * Unreachable is an Always online machine that is not connected. Unsupported is a machine this
 * client cannot use until one of them updates.
 */
export type EnvironmentListStatus =
  | "online"
  | "connecting"
  | "unsupported"
  | "unreachable"
  | "offline"
  | "off";

export interface EnvironmentListItem {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly os: string | null;
  readonly arch: string | null;
  readonly family: EnvironmentFamily;
  readonly machine: EnvironmentMachineKind;
  readonly local: boolean;
  readonly status: EnvironmentListStatus;
  /** The connection's own wording, such as a failure reason. */
  readonly statusText: string;
  /** The server measured that this machine stays online all day. Unknown counts as false. */
  readonly always: boolean;
  /** Pinned machines come first in every list of machines in the app. */
  readonly pinned: boolean;
  readonly route: ConnectionRouteKind | null;
  /** The address or name of the route in use. */
  readonly routeDetail: string | null;
  /** Live measurements. Null while the machine is not connected. */
  readonly resources: HostResourcesSnapshot | null;
  /** CPU use from 0 to 1, oldest first, sampled while the list is open. */
  readonly cpuHistory: readonly number[];
  /** Total memory and cores, remembered from the last connection. */
  readonly memoryBytes: number | null;
  readonly cores: number | null;
  readonly threads: number | null;
  readonly active: number | null;
  readonly latestThread: string | null;
  readonly seen: number | null;
  readonly seenLabel: string | null;
}

const GROUP_ORDER = {
  type: ["server", "mac", "windows", "linux", "other"],
  net: ["lan", "remote", "offline"],
  always: ["always", "demand"],
  none: ["all"],
} as const satisfies Record<ListGroup, readonly string[]>;
export type EnvironmentGroupKey = (typeof GROUP_ORDER)[ListGroup][number];

const isNear = (route: ConnectionRouteKind | null) => route === "lan" || route === "loopback";

export function diskUsedFraction(resources: HostResourcesSnapshot | null): number | null {
  const total = resources?.diskTotalBytes;
  const free = resources?.diskFreeBytes;
  return total && free != null ? Math.min(1, Math.max(0, 1 - free / total)) : null;
}

type Sortable = Pick<
  EnvironmentListItem,
  | "label"
  | "status"
  | "route"
  | "always"
  | "pinned"
  | "resources"
  | "memoryBytes"
  | "threads"
  | "active"
  | "seen"
>;
type Groupable = Pick<EnvironmentListItem, "family" | "status" | "route" | "always">;

function groupOf(item: Groupable, group: ListGroup): EnvironmentGroupKey {
  switch (group) {
    case "type":
      return item.family;
    case "net":
      return item.status !== "online" ? "offline" : isNear(item.route) ? "lan" : "remote";
    case "always":
      return item.always ? "always" : "demand";
    case "none":
      return "all";
  }
}

const STATUS_RANK = {
  online: 5,
  connecting: 4,
  unsupported: 3,
  unreachable: 2,
  offline: 1,
  off: 0,
};

/** Larger ranks sort first. Null is a missing measurement. */
function rank(item: Sortable, sort: Exclude<ListSort, "name">): number | null {
  const live = item.status === "online" ? item.resources : null;
  switch (sort) {
    case "ram":
      return item.memoryBytes;
    case "net":
      return item.status !== "online" || item.route === null ? null : Number(isNear(item.route));
    case "always":
      return Number(item.always);
    case "seen":
      return item.status === "online" ? Infinity : item.seen;
    case "threads":
      // Running threads decide the order. The total only breaks ties.
      return item.active === null ? null : item.active + (item.threads ?? 0) / 1e9;
    case "status":
      return STATUS_RANK[item.status];
    case "cpu":
      return live?.cpuUtilization ?? null;
    case "disk":
      return diskUsedFraction(live);
    case "up":
      return live?.uptimeSeconds ?? null;
  }
}

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function orderEnvironments<T extends Sortable>(
  items: readonly T[],
  sort: ListSort,
  reverse: boolean,
) {
  const direction = reverse ? -1 : 1;
  return items.toSorted((left, right) => {
    // A pin outranks the chosen sort, in either direction.
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    const byName = names.compare(left.label, right.label);
    if (sort === "name") return byName * direction;
    const a = rank(left, sort);
    const b = rank(right, sort);
    if (a === b) return byName;
    // Missing measurements stay at the bottom in either direction.
    if (a === null) return 1;
    if (b === null) return -1;
    return (b - a) * direction;
  });
}

/** Splits an ordered list into its groups, in a fixed group order, without empty groups. */
export function groupEnvironments<T extends Groupable>(items: readonly T[], group: ListGroup) {
  return GROUP_ORDER[group].flatMap((key: EnvironmentGroupKey) => {
    const members = items.filter((item) => groupOf(item, group) === key);
    return members.length > 0 ? [{ key, items: members }] : [];
  });
}

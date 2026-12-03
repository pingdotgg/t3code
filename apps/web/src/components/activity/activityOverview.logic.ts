export const ACTIVITY_KINDS = [
  "subagent",
  "command",
  "monitor",
  "queued_message",
  "scheduled_task",
  "delegate",
  "background_task",
] as const;

export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const ACTIVITY_STATUSES = [
  "running",
  "waiting",
  "queued",
  "scheduled",
  "completed",
  "failed",
  "stopped",
  "cancelled",
  "idle",
] as const;

export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number];

export type ActivityTone = "info" | "warning" | "muted" | "success" | "error";

/** Normalized input: each caller maps its own source (pending task, thread, schedule) to this. */
export interface ActivityItem {
  readonly id: string;
  readonly kind: ActivityKind;
  readonly title: string;
  readonly status: ActivityStatus;
  /** Milliseconds since the Unix epoch, or null when the source has no start time. */
  readonly startedAtMs: number | null;
  /** Required for a finished row to show how long it ran. */
  readonly finishedAtMs?: number | null;
  readonly detail?: string | null;
}

export type ActivityHeaderKey = ActivityStatus | ActivityKind;

export interface ActivityHeaderSegment {
  readonly key: ActivityHeaderKey;
  readonly count: number;
  readonly group: "status" | "kind";
}

export interface ActivityCounts {
  readonly statuses: Readonly<Record<ActivityStatus, number>>;
  readonly kinds: Readonly<Record<ActivityKind, number>>;
  readonly active: number;
  readonly previous: number;
}

export interface ActivityOverview {
  readonly active: readonly ActivityItem[];
  readonly previous: readonly ActivityItem[];
  readonly counts: ActivityCounts;
  readonly headerSegments: readonly ActivityHeaderSegment[];
}

const FINISHED_STATUSES: ReadonlySet<ActivityStatus> = new Set<ActivityStatus>([
  "completed",
  "failed",
  "stopped",
  "cancelled",
  "idle",
]);

const ACTIVE_STATUS_ORDER: readonly ActivityStatus[] = [
  "running",
  "waiting",
  "queued",
  "scheduled",
];

export function isFinishedActivityStatus(status: ActivityStatus): boolean {
  return FINISHED_STATUSES.has(status);
}

export function isActiveActivityStatus(status: ActivityStatus): boolean {
  return !isFinishedActivityStatus(status);
}

export function canStopActivity(item: ActivityItem): boolean {
  return isActiveActivityStatus(item.status);
}

export function activityTone(status: ActivityStatus): ActivityTone {
  switch (status) {
    case "running":
      return "info";
    case "waiting":
      return "warning";
    case "failed":
      return "error";
    case "completed":
      return "success";
    default:
      return "muted";
  }
}

/** Mirrors the timeline's elapsed format so the same work reads the same in both places. */
export function formatActivityElapsed(
  item: Pick<ActivityItem, "startedAtMs" | "finishedAtMs" | "status">,
  nowMs: number,
): string {
  if (item.startedAtMs === null) return "";
  const finished = isFinishedActivityStatus(item.status);
  if (finished && item.finishedAtMs == null) return "";
  const endMs = finished ? (item.finishedAtMs ?? item.startedAtMs) : nowMs;
  const seconds = Math.max(0, Math.floor((endMs - item.startedAtMs) / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) return `${seconds}s`;
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function emptyRecord<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

export function countActivities(items: ReadonlyArray<ActivityItem>): ActivityCounts {
  const statuses = emptyRecord(ACTIVITY_STATUSES);
  const kinds = emptyRecord(ACTIVITY_KINDS);
  let active = 0;
  let previous = 0;
  for (const item of items) {
    statuses[item.status] += 1;
    kinds[item.kind] += 1;
    if (isFinishedActivityStatus(item.status)) previous += 1;
    else active += 1;
  }
  return { statuses, kinds, active, previous };
}

/**
 * Status counts first, then kind counts. A lone kind covering every active row is
 * dropped so one running subagent reads "1 running", not "1 running · 1 subagent".
 */
export function activityHeaderSegments(
  active: ReadonlyArray<ActivityItem>,
): readonly ActivityHeaderSegment[] {
  const counts = countActivities(active);
  const segments: ActivityHeaderSegment[] = [];
  for (const status of ACTIVE_STATUS_ORDER) {
    if (counts.statuses[status] > 0) {
      segments.push({ key: status, count: counts.statuses[status], group: "status" });
    }
  }
  const presentKinds = ACTIVITY_KINDS.filter((kind) => counts.kinds[kind] > 0);
  const [onlyKind] = presentKinds;
  const loneKindCoversAll =
    presentKinds.length === 1 && onlyKind !== undefined && counts.kinds[onlyKind] === active.length;
  if (!loneKindCoversAll) {
    for (const kind of presentKinds) {
      segments.push({ key: kind, count: counts.kinds[kind], group: "kind" });
    }
  }
  return segments;
}

const HEADER_LABELS: Record<ActivityHeaderKey, string> = {
  running: "running",
  waiting: "waiting",
  queued: "queued",
  scheduled: "scheduled",
  completed: "completed",
  failed: "failed",
  stopped: "stopped",
  cancelled: "cancelled",
  idle: "idle",
  subagent: "subagent",
  command: "command",
  monitor: "monitor",
  queued_message: "queued message",
  scheduled_task: "scheduled task",
  delegate: "delegate",
  background_task: "background task",
};

const PLURAL_HEADERS: Partial<Record<ActivityHeaderKey, string>> = {
  subagent: "subagents",
  command: "commands",
  monitor: "monitors",
  queued_message: "queued messages",
  scheduled_task: "scheduled tasks",
  delegate: "delegates",
  background_task: "background tasks",
};

/** Plain-text form for tests and non-React callers; the component localizes the segments itself. */
export function formatActivityHeader(
  active: ReadonlyArray<ActivityItem>,
  formatSegment?: (key: ActivityHeaderKey, count: number) => string,
): string {
  const fallback = (key: ActivityHeaderKey, count: number) =>
    `${count} ${count === 1 || PLURAL_HEADERS[key] === undefined ? HEADER_LABELS[key] : PLURAL_HEADERS[key]}`;
  const format = formatSegment ?? fallback;
  return activityHeaderSegments(active)
    .map((segment) => format(segment.key, segment.count))
    .join(" · ");
}

function byActiveOrder(left: ActivityItem, right: ActivityItem): number {
  const statusOrder = (status: ActivityStatus) => ACTIVE_STATUS_ORDER.indexOf(status);
  const status = statusOrder(left.status) - statusOrder(right.status);
  if (status !== 0) return status;
  const started = (left.startedAtMs ?? Number.POSITIVE_INFINITY) -
    (right.startedAtMs ?? Number.POSITIVE_INFINITY);
  if (started !== 0) return started;
  return left.id.localeCompare(right.id);
}

function byPreviousOrder(left: ActivityItem, right: ActivityItem): number {
  const finished = (right.finishedAtMs ?? right.startedAtMs ?? 0) -
    (left.finishedAtMs ?? left.startedAtMs ?? 0);
  if (finished !== 0) return finished;
  return left.id.localeCompare(right.id);
}

export function buildActivityOverview(items: ReadonlyArray<ActivityItem>): ActivityOverview {
  const active = items.filter((item) => isActiveActivityStatus(item.status)).sort(byActiveOrder);
  const previous = items
    .filter((item) => isFinishedActivityStatus(item.status))
    .sort(byPreviousOrder);
  return {
    active,
    previous,
    counts: { ...countActivities(active), previous: previous.length },
    headerSegments: activityHeaderSegments(active),
  };
}

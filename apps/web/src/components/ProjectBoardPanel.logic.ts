import type {
  EnvironmentId,
  ProjectBoardItem,
  ProjectBoardItemId,
  ProjectBoardItemStatus,
  ThreadId,
} from "@t3tools/contracts";
import { groupProjectBoardItemsByArea } from "@t3tools/shared/projectBoard";

/** Cycle open/done statuses for the board row control. */
export function nextProjectBoardItemStatus(status: ProjectBoardItemStatus): ProjectBoardItemStatus {
  switch (status) {
    case "backlog":
      return "ready";
    case "ready":
      return "inProgress";
    case "inProgress":
      return "inReview";
    case "inReview":
      return "completed";
    case "blocked":
      return "ready";
    case "completed":
    case "cancelled":
      return "backlog";
  }
}

/** Find a local draft-session id for a board-linked thread id. */
export function findDraftIdForThread(input: {
  draftThreadsByThreadKey: Readonly<
    Record<string, { environmentId: EnvironmentId; threadId: ThreadId }>
  >;
  environmentId: EnvironmentId;
  threadId: ThreadId;
}): string | null {
  for (const [draftId, session] of Object.entries(input.draftThreadsByThreadKey)) {
    if (session.environmentId === input.environmentId && session.threadId === input.threadId) {
      return draftId;
    }
  }
  return null;
}

export const PROJECT_BOARD_STATUS_ORDER: ReadonlyArray<ProjectBoardItemStatus> = [
  "backlog",
  "ready",
  "inProgress",
  "inReview",
  "blocked",
  "completed",
  "cancelled",
];

const LEGACY_TITLE_PREFIX = /^\[([^\]]+)\]\s*/;

const PROJECT_BOARD_COCKPIT_STATUS_ORDER: ReadonlyArray<ProjectBoardItemStatus> = [
  "inProgress",
  "ready",
  "backlog",
  "completed",
  "cancelled",
];

export function projectBoardItemDisplayTitle(title: string): string {
  const prefix = LEGACY_TITLE_PREFIX.exec(title);
  const displayTitle = prefix ? title.slice(prefix[0].length).trim() : title;
  return displayTitle || title;
}

export function getProjectBoardCockpit(items: ReadonlyArray<ProjectBoardItem>) {
  const grouped = groupProjectBoardItems(items);
  const counts = {
    backlog: grouped.active.backlog.length,
    ready: grouped.active.ready.length,
    inProgress: grouped.active.inProgress.length,
    inReview: grouped.active.inReview.length,
    blocked: grouped.active.blocked.length,
    completed: grouped.active.completed.length,
    cancelled: grouped.active.cancelled.length,
    archived: grouped.archived.length,
  };
  const attention = [...grouped.active.blocked, ...grouped.active.inReview];

  attention.sort(
    (left, right) =>
      Number(left.status !== "blocked") - Number(right.status !== "blocked") ||
      right.updatedAt.localeCompare(left.updatedAt),
  );
  return {
    counts,
    attention,
    // Areas group within a status (e.g. Ready split into seo/mobile/media) so
    // an untouched area is visible without rereading every card. Skipped
    // when the status only spans one area — see groupProjectBoardItemsByArea.
    sections: PROJECT_BOARD_COCKPIT_STATUS_ORDER.map((status) => ({
      status,
      items: grouped.active[status],
      areaGroups: groupProjectBoardItemsByArea(grouped.active[status]),
    })).filter((section) => section.items.length > 0),
  };
}

export function groupProjectBoardItems(items: ReadonlyArray<ProjectBoardItem>): {
  active: Record<ProjectBoardItemStatus, ProjectBoardItem[]>;
  archived: ProjectBoardItem[];
} {
  const active: Record<ProjectBoardItemStatus, ProjectBoardItem[]> = {
    backlog: [],
    ready: [],
    inProgress: [],
    inReview: [],
    blocked: [],
    completed: [],
    cancelled: [],
  };
  const archived: ProjectBoardItem[] = [];
  for (const item of items) {
    if (item.archivedAt) archived.push(item);
    else active[item.status].push(item);
  }
  for (const status of PROJECT_BOARD_STATUS_ORDER) {
    active[status].sort((a, b) =>
      status === "completed" || status === "cancelled"
        ? b.updatedAt.localeCompare(a.updatedAt)
        : a.createdAt.localeCompare(b.createdAt),
    );
  }
  archived.sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
  return { active, archived };
}

export interface BoardItemDraft {
  title: string;
  notes: string;
  status: ProjectBoardItemStatus;
  area: string;
  briefGoal: string;
  briefCriteria: string;
  briefFiles: string;
  briefNotes: string;
  externalRefs: string;
  relatedItemIds: ProjectBoardItemId[];
}

export function createBoardItemDraft(item: ProjectBoardItem): BoardItemDraft {
  return {
    title: item.title,
    notes: item.notes ?? "",
    status: item.status,
    area: item.area ?? "",
    briefGoal: item.brief?.goal ?? "",
    briefCriteria: item.brief?.acceptanceCriteria.join("\n") ?? "",
    briefFiles: item.brief?.importantFiles.join("\n") ?? "",
    briefNotes: item.brief?.notes ?? "",
    externalRefs: item.externalRefs?.join("\n") ?? "",
    relatedItemIds: item.relatedItemIds ? [...item.relatedItemIds] : [],
  };
}

/** Distinct areas across all items, sorted, for a filter control. Items without an area don't contribute — "All" already covers them. */
export function getProjectBoardAreas(items: ReadonlyArray<ProjectBoardItem>): string[] {
  const areas = new Set<string>();
  for (const item of items) {
    if (item.area) areas.add(item.area);
  }
  return [...areas].sort();
}

export function filterProjectBoardItemsByArea(
  items: ReadonlyArray<ProjectBoardItem>,
  area: string | null,
): ProjectBoardItem[] {
  if (area === null) return [...items];
  return items.filter((item) => item.area === area);
}

/** Case-insensitive match against title, notes, and area — the fields a user would recall a card by. */
export function filterProjectBoardItemsByQuery(
  items: ReadonlyArray<ProjectBoardItem>,
  query: string,
): ProjectBoardItem[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) return [...items];
  return items.filter((item) =>
    [projectBoardItemDisplayTitle(item.title), item.notes, item.area].some((field) =>
      field?.toLowerCase().includes(trimmed),
    ),
  );
}

/** Names the card only: the server puts its brief and latest handoff into the thread's turn. */
export function buildBoardImplementPrompt(item: ProjectBoardItem): string {
  return `Work on project board card ${item.id}: ${item.title}`;
}

export function projectBoardStatusLabel(status: ProjectBoardItemStatus): string {
  switch (status) {
    case "backlog":
      return "Backlog";
    case "ready":
      return "Ready";
    case "inProgress":
      return "In progress";
    case "inReview":
      return "In review";
    case "blocked":
      return "Blocked";
    case "completed":
      return "Done";
    case "cancelled":
      return "Cancelled";
  }
}

import type {
  ProjectBoardHandoff,
  ProjectBoardItem,
  ProjectBoardItemId,
  ProjectBoardItemStatus,
  TurnId,
} from "@t3tools/contracts";

export const PROJECT_BOARD_LINKED_TURN_LIMIT = 20;
export const PROJECT_BOARD_DIGEST_ITEM_LIMIT = 20;
const PROJECT_BOARD_HANDOFF_HISTORY_LIMIT = 10;
const PROJECT_BOARD_EXTERNAL_REF_LIMIT = 10;
const PROJECT_BOARD_RELATED_ITEM_LIMIT = 20;
const PROJECT_BOARD_SHORT_ID_LENGTH = 8;

/**
 * Finds a card by its full id or by the short id the digest prints. A short id
 * must be at least 8 characters and match exactly one card.
 */
export function findProjectBoardItem<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  id: string,
): T | undefined {
  const exact = items.find((item) => item.id === id);
  if (exact || id.length < PROJECT_BOARD_SHORT_ID_LENGTH) return exact;
  const matches = items.filter((item) => item.id.startsWith(id));
  return matches.length === 1 ? matches[0] : undefined;
}

const CARD_ID_TOKEN = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\b/gi;

/** The first card a message names by full or short id, so its thread can start from the brief. */
export function findReferencedProjectBoardItem(
  items: ReadonlyArray<ProjectBoardItem>,
  text: string,
): ProjectBoardItem | undefined {
  for (const token of text.match(CARD_ID_TOKEN) ?? []) {
    const item = findProjectBoardItem(items, token.toLowerCase());
    if (item) return item;
  }
  return undefined;
}

/**
 * The card a thread was pointed at, sent with its first turn. Carrying the
 * brief and asking for one closing call saves the agent's own board reads and
 * status moves, each a full model round trip.
 */
export function formatProjectBoardCardPrompt(item: ProjectBoardItem): string {
  const lines = [
    `<t3_board_card id="${item.id}">`,
    "This thread works on the project board card below. Its brief is here, so do not call board_get_brief for it. The server has already set it in progress.",
    "",
    `Title: ${item.title}`,
  ];
  const brief = item.brief;
  if (brief) {
    lines.push(`Goal: ${brief.goal}`);
    if (brief.acceptanceCriteria.length > 0) {
      lines.push("Acceptance criteria:", ...brief.acceptanceCriteria.map((line) => `- ${line}`));
    }
    if (brief.importantFiles.length > 0) {
      lines.push(`Important files: ${brief.importantFiles.join(", ")}`);
    }
    if (brief.notes) lines.push(`Notes: ${brief.notes}`);
  }
  if (item.notes) lines.push(`Card notes: ${item.notes}`);
  const handoff = item.latestHandoff;
  if (handoff) {
    lines.push(`Latest handoff: ${handoff.summary} Next step: ${handoff.nextStep}`);
  }
  lines.push(
    "",
    `When the work is done, call board_handoff once with itemId "${item.id}", summary (what you did), nextStep (what is left) and status "inReview".`,
    "</t3_board_card>",
  );
  return lines.join("\n");
}

/** The id the digest prints: its first 8 characters, unless another card shares them. */
function projectBoardShortId(items: ReadonlyArray<ProjectBoardItem>, id: string): string {
  const prefix = id.slice(0, PROJECT_BOARD_SHORT_ID_LENGTH);
  const shared = items.filter((item) => item.id.startsWith(prefix)).length > 1;
  return shared ? id : prefix;
}

export function mergeProjectBoardLinkedTurnIds(input: {
  existing: ReadonlyArray<TurnId> | undefined;
  linkedTurnIds?: ReadonlyArray<TurnId> | undefined;
  linkTurnId?: TurnId | null | undefined;
  limit?: number;
}): TurnId[] {
  const limit = input.limit ?? PROJECT_BOARD_LINKED_TURN_LIMIT;
  const base =
    input.linkedTurnIds !== undefined ? [...input.linkedTurnIds] : [...(input.existing ?? [])];
  if (input.linkTurnId) {
    if (!base.includes(input.linkTurnId)) {
      base.push(input.linkTurnId);
    }
  }
  if (base.length <= limit) return base;
  return base.slice(base.length - limit);
}

/** Prepends a new handoff and caps the history so shell snapshots stay small. */
export function pushProjectBoardHandoffHistory(input: {
  existing: ReadonlyArray<ProjectBoardHandoff> | undefined;
  handoff: ProjectBoardHandoff;
  limit?: number;
}): ProjectBoardHandoff[] {
  const limit = input.limit ?? PROJECT_BOARD_HANDOFF_HISTORY_LIMIT;
  return [input.handoff, ...(input.existing ?? [])].slice(0, limit);
}

export function mergeProjectBoardExternalRefs(input: {
  existing: ReadonlyArray<string> | undefined;
  externalRefs?: ReadonlyArray<string> | undefined;
  limit?: number;
}): string[] {
  const limit = input.limit ?? PROJECT_BOARD_EXTERNAL_REF_LIMIT;
  const base =
    input.externalRefs !== undefined ? [...input.externalRefs] : [...(input.existing ?? [])];
  return base.slice(0, limit);
}

/** Replaces the full related-item list; drops self-references and duplicates. */
export function mergeProjectBoardRelatedItemIds(input: {
  existing: ReadonlyArray<ProjectBoardItemId> | undefined;
  relatedItemIds?: ReadonlyArray<ProjectBoardItemId> | undefined;
  selfId: ProjectBoardItemId;
  limit?: number;
}): ProjectBoardItemId[] {
  const limit = input.limit ?? PROJECT_BOARD_RELATED_ITEM_LIMIT;
  const base =
    input.relatedItemIds !== undefined ? [...input.relatedItemIds] : [...(input.existing ?? [])];
  const deduped = [...new Set(base)].filter((id) => id !== input.selfId);
  return deduped.slice(0, limit);
}

export function indexProjectBoardItemsByTurnId(
  items: ReadonlyArray<ProjectBoardItem>,
): Map<TurnId, ProjectBoardItem[]> {
  const byTurnId = new Map<TurnId, ProjectBoardItem[]>();
  for (const item of items) {
    for (const turnId of item.linkedTurnIds ?? []) {
      const existing = byTurnId.get(turnId);
      if (existing) existing.push(item);
      else byTurnId.set(turnId, [item]);
    }
  }
  return byTurnId;
}

function statusSectionLabel(status: ProjectBoardItemStatus): string {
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

/**
 * Split items into area groups: named areas sorted alphabetically, then
 * uncategorized (area: null) last. A single group back means the caller
 * shouldn't bother rendering area headers — nothing to distinguish.
 */
export function groupProjectBoardItemsByArea(
  items: ReadonlyArray<ProjectBoardItem>,
): Array<{ area: string | null; items: ProjectBoardItem[] }> {
  const byArea = new Map<string, ProjectBoardItem[]>();
  for (const item of items) {
    const key = item.area ?? "";
    const group = byArea.get(key);
    if (group) group.push(item);
    else byArea.set(key, [item]);
  }
  const areaNames = [...byArea.keys()].filter((name) => name !== "").sort();
  const groups: Array<{ area: string | null; items: ProjectBoardItem[] }> = areaNames.map(
    (area) => ({ area, items: byArea.get(area) ?? [] }),
  );
  const uncategorized = byArea.get("");
  if (uncategorized) groups.push({ area: null, items: uncategorized });
  return groups;
}

/**
 * Compact board digest for humans and agents — not a full dump of notes.
 */
export function formatProjectBoardDigest(items: ReadonlyArray<ProjectBoardItem>): string {
  const activeItems = items.filter((item) => !item.archivedAt);
  const archivedCount = items.length - activeItems.length;
  const statuses: ReadonlyArray<ProjectBoardItemStatus> = [
    "backlog",
    "ready",
    "inProgress",
    "inReview",
    "blocked",
    "completed",
    "cancelled",
  ];
  const byStatus = Object.fromEntries(
    statuses.map((status) => [status, activeItems.filter((item) => item.status === status)]),
  ) as Record<ProjectBoardItemStatus, ProjectBoardItem[]>;

  if (activeItems.length === 0) {
    return [
      "Project board digest",
      "",
      archivedCount === 0 ? "Board is empty." : `No active items (${archivedCount} archived).`,
    ].join("\n");
  }

  const lines = [
    "Project board digest",
    "",
    `Totals: ${byStatus.inProgress.length} in progress, ${byStatus.backlog.length} backlog, ${byStatus.ready.length} ready, ${byStatus.inReview.length} in review, ${byStatus.blocked.length} blocked, ${byStatus.completed.length} done, ${byStatus.cancelled.length} cancelled (${activeItems.length} active${archivedCount > 0 ? `, ${archivedCount} archived` : ""}).`,
  ];

  const itemLine = (item: ProjectBoardItem): string => {
    const turnCount = item.linkedTurnIds?.length ?? 0;
    const turnSuffix =
      turnCount > 0 ? ` · ${turnCount} linked turn${turnCount === 1 ? "" : "s"}` : "";
    return `- [${projectBoardShortId(items, item.id)}] ${item.title}${turnSuffix}`;
  };

  const appendSection = (status: ProjectBoardItemStatus, sectionItems: ProjectBoardItem[]) => {
    if (sectionItems.length === 0) return;
    lines.push("", `${statusSectionLabel(status)}:`);

    // Grouped by area so an agent can see at a glance which areas a status
    // hasn't touched yet, without rereading every card. Skipped when the
    // section only spans one area (or none): a heading over a single group
    // teaches nothing and costs a line.
    const groups = groupProjectBoardItemsByArea(sectionItems);
    if (groups.length <= 1) {
      for (const item of sectionItems) lines.push(itemLine(item));
      return;
    }

    for (const group of groups) {
      lines.push(`  ${group.area ?? "Uncategorized"}:`);
      for (const item of group.items) lines.push(`  ${itemLine(item)}`);
    }
  };

  const digestStatusOrder: ReadonlyArray<ProjectBoardItemStatus> = [
    "inProgress",
    "ready",
    "inReview",
    "blocked",
    "backlog",
    "completed",
    "cancelled",
  ];
  let remainingItems = PROJECT_BOARD_DIGEST_ITEM_LIMIT;
  for (const status of digestStatusOrder) {
    const sectionItems = byStatus[status].slice(0, remainingItems);
    appendSection(status, sectionItems);
    remainingItems -= sectionItems.length;
  }
  if (activeItems.length > PROJECT_BOARD_DIGEST_ITEM_LIMIT) {
    lines.push(
      `- …and ${activeItems.length - PROJECT_BOARD_DIGEST_ITEM_LIMIT} more active items; use board_list with status and pagination to browse them.`,
    );
  }

  return lines.join("\n");
}

import {
  PROJECT_MEMORY_AUDIT_ACTIVE_THRESHOLD,
  PROJECT_MEMORY_AUDIT_INTERVAL_DAYS,
  PROJECT_MEMORY_COLD_DAYS,
  type ProjectMemoryAuditApplyAction,
  type ProjectMemoryAuditSuggestion,
  type ProjectMemoryEntry,
} from "@t3tools/contracts";

const MS_PER_DAY = 86_400_000;

interface MemoryUsageState {
  readonly hitCount: number;
  readonly idleDays: number;
  readonly isCold: boolean;
  readonly hasEverBeenRead: boolean;
}

interface MemoryAuditReminderState {
  readonly shouldRemind: boolean;
  readonly activeCount: number;
  readonly overCountThreshold: boolean;
  readonly daysSinceLastAudit: number | null;
  readonly overdueByAge: boolean;
}

export function computeMemoryUsageState(
  entry: Pick<ProjectMemoryEntry, "status" | "pinned" | "hitCount" | "lastUsedAt" | "updatedAt">,
  nowMs: number,
): MemoryUsageState {
  const referenceIso = entry.lastUsedAt ?? entry.updatedAt;
  const referenceMs = Date.parse(referenceIso);
  const idleDays =
    Number.isFinite(referenceMs) && nowMs > referenceMs
      ? Math.floor((nowMs - referenceMs) / MS_PER_DAY)
      : 0;
  return {
    hitCount: entry.hitCount,
    idleDays,
    isCold: entry.status === "active" && !entry.pinned && idleDays >= PROJECT_MEMORY_COLD_DAYS,
    hasEverBeenRead: entry.hitCount > 0 && entry.lastUsedAt !== null,
  };
}

export function computeMemoryAuditReminder(input: {
  readonly activeMemories: ReadonlyArray<Pick<ProjectMemoryEntry, "createdAt">>;
  readonly lastMemoryAuditAt: string | null;
  readonly nowMs: number;
}): MemoryAuditReminderState {
  const activeCount = input.activeMemories.length;
  if (activeCount === 0) {
    return {
      shouldRemind: false,
      activeCount: 0,
      overCountThreshold: false,
      daysSinceLastAudit: null,
      overdueByAge: false,
    };
  }

  const overCountThreshold = activeCount > PROJECT_MEMORY_AUDIT_ACTIVE_THRESHOLD;
  if (input.lastMemoryAuditAt !== null) {
    const lastAuditMs = Date.parse(input.lastMemoryAuditAt);
    const daysSinceLastAudit =
      Number.isFinite(lastAuditMs) && input.nowMs > lastAuditMs
        ? Math.floor((input.nowMs - lastAuditMs) / MS_PER_DAY)
        : 0;
    const overdueByAge = daysSinceLastAudit > PROJECT_MEMORY_AUDIT_INTERVAL_DAYS;
    return {
      shouldRemind: overCountThreshold || overdueByAge,
      activeCount,
      overCountThreshold,
      daysSinceLastAudit,
      overdueByAge,
    };
  }

  let oldestCreatedMs = Number.POSITIVE_INFINITY;
  for (const entry of input.activeMemories) {
    const createdMs = Date.parse(entry.createdAt);
    if (Number.isFinite(createdMs) && createdMs < oldestCreatedMs) {
      oldestCreatedMs = createdMs;
    }
  }
  const oldestDays =
    Number.isFinite(oldestCreatedMs) && input.nowMs > oldestCreatedMs
      ? Math.floor((input.nowMs - oldestCreatedMs) / MS_PER_DAY)
      : 0;
  const overdueByAge = oldestDays > PROJECT_MEMORY_AUDIT_INTERVAL_DAYS;
  return {
    shouldRemind: overCountThreshold || overdueByAge,
    activeCount,
    overCountThreshold,
    daysSinceLastAudit: null,
    overdueByAge,
  };
}

/** Safe reversible operations (archive, merge) default checked; destructive delete requires explicit opt-in. */
export function defaultSelectedAuditSuggestionIds(
  suggestions: ReadonlyArray<ProjectMemoryAuditSuggestion>,
): ReadonlySet<string> {
  return new Set(
    suggestions
      .filter((suggestion) => suggestion.kind !== "delete")
      .map((suggestion) => suggestion.id),
  );
}

export function buildAuditApplyActions(
  suggestions: ReadonlyArray<ProjectMemoryAuditSuggestion>,
  selectedIds: ReadonlySet<string>,
): ReadonlyArray<ProjectMemoryAuditApplyAction> {
  const actions: Array<ProjectMemoryAuditApplyAction> = [];
  for (const suggestion of suggestions) {
    if (!selectedIds.has(suggestion.id)) continue;
    if (suggestion.kind === "archive") {
      actions.push({ kind: "archive", memoryId: suggestion.memoryId });
    } else if (suggestion.kind === "delete") {
      actions.push({ kind: "delete", memoryId: suggestion.memoryId });
    } else {
      actions.push({
        kind: "merge",
        sourceMemoryIds: suggestion.sourceMemoryIds,
        category: suggestion.mergedCategory,
        title: suggestion.mergedTitle,
        content: suggestion.mergedContent,
        pinned: suggestion.mergedPinned,
      });
    }
  }
  return actions;
}

import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";

import type { ShellCacheOrigin, StoredOrchestrationShellSnapshot } from "./orchestrationCache.ts";
import { ORCHESTRATION_CACHE_SCHEMA_VERSION } from "./orchestrationCacheVersion.ts";

type DateKey = {
  [K in keyof OrchestrationV2ThreadShell]-?: DateTime.Utc extends OrchestrationV2ThreadShell[K]
    ? K
    : never;
}[keyof OrchestrationV2ThreadShell];

// Every date field of a row; a new one in the schema fails to compile here until it is listed.
const DATE_KEYS = Object.entries({
  createdAt: "required",
  updatedAt: "required",
  latestRunRequestedAt: "optional",
  latestRunStartedAt: "optional",
  latestRunCompletedAt: "optional",
  activityRunStartedAt: "optional",
  latestUserMessageAt: "optional",
  latestUserAuthoredMessageAt: "optional",
  archivedAt: "optional",
  settledAt: "optional",
  unsettledAt: "optional",
  snoozedUntil: "optional",
  snoozedAt: "optional",
  pinnedAt: "optional",
  autoSettleDisabledAt: "optional",
  activeOrderAt: "optional",
  lastVisitedAt: "optional",
  deletedAt: "optional",
} satisfies Record<DateKey, "required" | "optional">);

function reviveDate(record: Record<PropertyKey, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "string") return false;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return false;
  record[key] = DateTime.makeUnsafe(ms);
  return true;
}

function reviveNestedDate(value: unknown, key: string): boolean {
  if (value === undefined || value === null) return true;
  return Predicate.isObject(value) && reviveDate(value, key);
}

function reviveThreadRow(row: unknown): boolean {
  if (!Predicate.isObject(row) || typeof row.id !== "string" || typeof row.projectId !== "string") {
    return false;
  }
  for (const [key, presence] of DATE_KEYS) {
    const value = row[key];
    if (presence === "optional" && (value === undefined || value === null)) continue;
    if (!reviveDate(row, key)) return false;
  }
  if (
    !reviveNestedDate(row.pendingRuntimeRequest, "createdAt") ||
    !reviveNestedDate(row.latestVisibleMessage, "updatedAt") ||
    !reviveNestedDate(row.titleRegeneration, "startedAt") ||
    !reviveNestedDate(row.lastTitleRegeneration, "completedAt")
  ) {
    return false;
  }
  row.pendingBackgroundTasks ??= [];
  row.providerInstanceHistory ??= [];
  return true;
}

const isOrigin = (origin: unknown): origin is ShellCacheOrigin =>
  Predicate.isObject(origin) &&
  typeof origin.serverVersion === "string" &&
  (origin.databaseMigration === null || typeof origin.databaseMigration === "number") &&
  typeof origin.omitIdleSubagents === "boolean" &&
  typeof origin.omitOlderSettled === "boolean" &&
  typeof origin.snapshotAt === "number";

/**
 * Turns a parsed shell cache record into its decoded form in place, without a schema decode: the
 * app encoded the record after it decoded the same rows, so only the dates differ. Returns null for
 * an unexpected shape; the record can be part revived then, so parse it again for a full decode.
 */
export function reviveStoredShellSnapshot(
  parsed: unknown,
): typeof StoredOrchestrationShellSnapshot.Type | null {
  if (
    !Predicate.isObject(parsed) ||
    parsed.schemaVersion !== ORCHESTRATION_CACHE_SCHEMA_VERSION ||
    typeof parsed.environmentId !== "string" ||
    (parsed.origin !== undefined && !isOrigin(parsed.origin))
  ) {
    return null;
  }
  const snapshot = parsed.snapshot;
  if (
    !Predicate.isObject(snapshot) ||
    typeof snapshot.schemaVersion !== "number" ||
    typeof snapshot.snapshotSequence !== "number" ||
    !Array.isArray(snapshot.projects) ||
    !Array.isArray(snapshot.threads) ||
    !Array.isArray(snapshot.archivedThreads) ||
    !snapshot.threads.every(reviveThreadRow) ||
    !snapshot.archivedThreads.every(reviveThreadRow)
  ) {
    return null;
  }
  return parsed as unknown as typeof StoredOrchestrationShellSnapshot.Type;
}

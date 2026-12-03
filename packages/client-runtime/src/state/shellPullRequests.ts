import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
} from "../platform/orchestrationCache.ts";

export interface DeferredShellSnapshot extends OrchestrationV2ShellSnapshot {
  readonly loadPullRequests?: Effect.Effect<
    ReadonlyMap<ThreadId, ReadonlyArray<ThreadPullRequestLink>>
  >;
}

// A zero sleep is a microtask yield, which on React Native runs before the next frame.
// A 1ms sleep takes a host timer, so the rows can render before the deferred decode.
const yieldToHost = Effect.sleep("1 millis");

const decodeThreadLinks = Schema.decodeUnknownEffect(
  Schema.UndefinedOr(Schema.toCodecJson(Schema.Array(ThreadPullRequestLink))),
);
const LINKS_PER_BATCH = 400;
const DECODE_SLICE_NS = 4_000_000n;

/**
 * Removes each parsed thread row's pull request links from `snapshot` in place and returns
 * them in row order, for `deferPullRequests` once the rows are decoded.
 */
function detachPullRequests(snapshot: unknown): ReadonlyArray<unknown> {
  if (!Predicate.isObject(snapshot)) return [];
  const rows: unknown = snapshot.threads;
  if (!Array.isArray(rows)) return [];
  return rows.map((row: unknown) => {
    if (!Predicate.isObject(row)) return undefined;
    const links = row.pullRequests;
    delete row.pullRequests;
    return links;
  });
}

function deferPullRequests<S extends OrchestrationV2ShellSnapshot>(
  snapshot: S,
  rawLinks: ReadonlyArray<unknown>,
): S & Required<Pick<DeferredShellSnapshot, "loadPullRequests">> {
  const threadIds = snapshot.threads.map((thread) => thread.id);
  // Schema decoding runs when called, so each thread's decode is built after a yield.
  const loadPullRequests = Effect.gen(function* () {
    const linksByThreadId = new Map<ThreadId, ReadonlyArray<ThreadPullRequestLink>>();
    let batchSize = LINKS_PER_BATCH;
    let deadline = 0n;
    for (const [index, threadId] of threadIds.entries()) {
      const raw = rawLinks[index];
      if (raw === undefined) continue;
      const size = Array.isArray(raw) ? raw.length : 1;
      if (batchSize + size > LINKS_PER_BATCH || (yield* Clock.monotonicTimeNanos) >= deadline) {
        yield* yieldToHost;
        batchSize = 0;
        deadline = (yield* Clock.monotonicTimeNanos) + DECODE_SLICE_NS;
      }
      batchSize += size;
      const links = yield* decodeThreadLinks(raw).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Discarding unreadable shell pull request links.", {
            threadId,
            cause: String(cause),
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (links !== undefined) linksByThreadId.set(threadId, links);
    }
    return linksByThreadId as ReadonlyMap<ThreadId, ReadonlyArray<ThreadPullRequestLink>>;
  });
  return { ...snapshot, loadPullRequests };
}

const decodeShellSnapshotJson = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ShellSnapshot),
);

export const decodeShellSnapshotDeferringPullRequests = Effect.fnUntraced(function* (
  json: unknown,
) {
  const rawLinks = detachPullRequests(json);
  const snapshot = yield* decodeShellSnapshotJson(json);
  return rawLinks.some((links) => links !== undefined)
    ? deferPullRequests(snapshot, rawLinks)
    : snapshot;
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeStoredShell = Schema.decodeUnknownEffect(StoredOrchestrationShellSnapshot);

const OPTIONAL_NULLABLE_SHELL_DATE_KEYS = [
  "latestRunRequestedAt",
  "latestRunStartedAt",
  "latestRunCompletedAt",
  "activityRunStartedAt",
  "latestUserAuthoredMessageAt",
  "unsettledAt",
  "snoozedUntil",
  "snoozedAt",
  "pinnedAt",
  "autoSettleDisabledAt",
  "lastVisitedAt",
] as const;

function parseUtcDateTime(value: unknown): DateTime.Utc | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? parsed.value : undefined;
}

function hydrateRequiredDate(record: Record<string, unknown>, key: string): boolean {
  const parsed = parseUtcDateTime(record[key]);
  if (parsed === undefined) return false;
  record[key] = parsed;
  return true;
}

function hydrateNullableDate(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (value === null) return true;
  const parsed = parseUtcDateTime(value);
  if (parsed === undefined) return false;
  record[key] = parsed;
  return true;
}

function hydrateOptionalNullableDate(record: Record<string, unknown>, key: string): boolean {
  if (!(key in record) || record[key] === undefined) return true;
  return hydrateNullableDate(record, key);
}

function hydrateTrustedThreadShell(raw: unknown): boolean {
  if (!Predicate.isObject(raw)) return false;
  const row = raw as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    row.id.length === 0 ||
    typeof row.projectId !== "string" ||
    row.projectId.length === 0 ||
    typeof row.title !== "string" ||
    typeof row.providerInstanceId !== "string" ||
    typeof row.status !== "string" ||
    typeof row.hasActionableProposedPlan !== "boolean" ||
    typeof row.itemCount !== "number" ||
    !Number.isInteger(row.itemCount) ||
    row.itemCount < 0 ||
    typeof row.visibleItemCount !== "number" ||
    !Number.isInteger(row.visibleItemCount) ||
    row.visibleItemCount < 0 ||
    !Predicate.isObject(row.lineage) ||
    !Predicate.isObject(row.modelSelection)
  ) {
    return false;
  }
  if (!hydrateRequiredDate(row, "createdAt") || !hydrateRequiredDate(row, "updatedAt")) {
    return false;
  }
  if (
    !hydrateNullableDate(row, "latestUserMessageAt") ||
    !hydrateNullableDate(row, "archivedAt") ||
    !hydrateNullableDate(row, "settledAt") ||
    !hydrateNullableDate(row, "deletedAt")
  ) {
    return false;
  }
  for (const key of OPTIONAL_NULLABLE_SHELL_DATE_KEYS) {
    if (!hydrateOptionalNullableDate(row, key)) return false;
  }
  if (row.pendingRuntimeRequest !== null) {
    if (
      !Predicate.isObject(row.pendingRuntimeRequest) ||
      !hydrateRequiredDate(row.pendingRuntimeRequest as Record<string, unknown>, "createdAt")
    ) {
      return false;
    }
  }
  if (row.latestVisibleMessage !== null) {
    if (
      !Predicate.isObject(row.latestVisibleMessage) ||
      !hydrateRequiredDate(row.latestVisibleMessage as Record<string, unknown>, "updatedAt")
    ) {
      return false;
    }
  }
  if (row.titleRegeneration !== undefined && row.titleRegeneration !== null) {
    if (
      !Predicate.isObject(row.titleRegeneration) ||
      !hydrateRequiredDate(row.titleRegeneration as Record<string, unknown>, "startedAt")
    ) {
      return false;
    }
  }
  if (row.lastTitleRegeneration !== undefined && row.lastTitleRegeneration !== null) {
    if (
      !Predicate.isObject(row.lastTitleRegeneration) ||
      !hydrateRequiredDate(row.lastTitleRegeneration as Record<string, unknown>, "completedAt")
    ) {
      return false;
    }
  }
  if (row.pendingBackgroundTasks === undefined) row.pendingBackgroundTasks = [];
  if (row.providerInstanceHistory === undefined) row.providerInstanceHistory = [];
  return true;
}

function isValidTrustedProject(raw: unknown): boolean {
  if (!Predicate.isObject(raw)) return false;
  const project = raw as Record<string, unknown>;
  return (
    typeof project.id === "string" &&
    project.id.length > 0 &&
    typeof project.title === "string" &&
    typeof project.workspaceRoot === "string" &&
    Array.isArray(project.scripts)
  );
}

function isValidTrustedOrigin(raw: unknown): boolean {
  if (raw === undefined) return true;
  if (!Predicate.isObject(raw)) return false;
  const origin = raw as Record<string, unknown>;
  return (
    typeof origin.serverVersion === "string" &&
    (origin.databaseMigration === null ||
      (typeof origin.databaseMigration === "number" &&
        Number.isInteger(origin.databaseMigration))) &&
    typeof origin.omitIdleSubagents === "boolean" &&
    typeof origin.omitOlderSettled === "boolean" &&
    typeof origin.snapshotAt === "number" &&
    Number.isFinite(origin.snapshotAt) &&
    (origin.knownProjectIdentities === undefined ||
      typeof origin.knownProjectIdentities === "string")
  );
}

/**
 * Fast-path hydration for app-owned versioned SQLite shell snapshots. Validates the envelope,
 * origin, and required row fields and converts ISO timestamps to `DateTime.Utc` in place,
 * avoiding full Effect Schema validation across thousands of cached rows on every boot.
 * Returns `undefined` on any mismatch so the caller falls back to full Schema decoding.
 */
function hydrateTrustedStoredShell(
  parsed: unknown,
): typeof StoredOrchestrationShellSnapshot.Type | undefined {
  if (!Predicate.isObject(parsed)) return undefined;
  const root = parsed as Record<string, unknown>;
  if (
    root.schemaVersion !== ORCHESTRATION_CACHE_SCHEMA_VERSION ||
    typeof root.environmentId !== "string" ||
    root.environmentId.trim().length === 0 ||
    !isValidTrustedOrigin(root.origin) ||
    !Predicate.isObject(root.snapshot)
  ) {
    return undefined;
  }
  const snapshot = root.snapshot as Record<string, unknown>;
  if (
    typeof snapshot.schemaVersion !== "number" ||
    !Number.isInteger(snapshot.schemaVersion) ||
    snapshot.schemaVersion <= 0 ||
    typeof snapshot.snapshotSequence !== "number" ||
    !Number.isInteger(snapshot.snapshotSequence) ||
    snapshot.snapshotSequence < 0 ||
    !Array.isArray(snapshot.projects) ||
    !Array.isArray(snapshot.threads) ||
    !Array.isArray(snapshot.archivedThreads)
  ) {
    return undefined;
  }
  if (snapshot.olderSettled !== undefined) {
    if (
      !Predicate.isObject(snapshot.olderSettled) ||
      typeof (snapshot.olderSettled as Record<string, unknown>).before !== "string" ||
      typeof (snapshot.olderSettled as Record<string, unknown>).asOfSequence !== "number" ||
      !Array.isArray((snapshot.olderSettled as Record<string, unknown>).counts)
    ) {
      return undefined;
    }
  }
  for (const project of snapshot.projects) {
    if (!isValidTrustedProject(project)) return undefined;
  }
  for (const thread of snapshot.threads) {
    if (!hydrateTrustedThreadShell(thread)) return undefined;
  }
  for (const thread of snapshot.archivedThreads) {
    if (!hydrateTrustedThreadShell(thread)) return undefined;
  }
  return root as unknown as typeof StoredOrchestrationShellSnapshot.Type;
}

export const decodeStoredShellSnapshot = Effect.fnUntraced(function* (raw: string) {
  const parsed = yield* decodeJson(raw);
  const rawLinks = Predicate.isObject(parsed) ? detachPullRequests(parsed.snapshot) : [];
  const trusted = hydrateTrustedStoredShell(parsed);
  if (trusted !== undefined) {
    if (!rawLinks.some((links) => links !== undefined)) return trusted;
    return { ...trusted, snapshot: deferPullRequests(trusted.snapshot, rawLinks) };
  }
  // Re-parse on fallback so any in-place fast-path mutations never taint full Schema decoding.
  const fresh = yield* decodeJson(raw);
  const fallbackLinks = Predicate.isObject(fresh) ? detachPullRequests(fresh.snapshot) : [];
  const stored = yield* decodeStoredShell(fresh);
  if (!fallbackLinks.some((links) => links !== undefined)) return stored;
  return { ...stored, snapshot: deferPullRequests(stored.snapshot, fallbackLinks) };
});

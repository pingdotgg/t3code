import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  isOrchestrationV2WorkActive,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetThreadProjectionError,
  type EnvironmentId as EnvironmentIdType,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ThreadId as ThreadIdType,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";

import { observeServerTime } from "../clock.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { connectionProjectionPhase } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { onShellThreadAppeared } from "./shellThreadPresence.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  isAuthorizationFailure,
  request,
  subscribeDynamicWithInput,
  subscriptionRetryDelay,
} from "../rpc/client.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  restoreCachedProjectionVisibility,
} from "./orchestrationV2Projection.ts";
import { THREAD_SNAPSHOT_IDLE_TTL_MS } from "./threadRetention.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";
import {
  applyHistoryPageMeta,
  applyHistoryRangeMeta,
  clearActiveHistoryLoading,
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  EMPTY_THREAD_HISTORY_META,
  holdsHistoryCursor,
  mergeOlderHistoryIntoProjection,
  mergeOlderSubagentsIntoProjection,
  nextEarlierHistoryContinuationBudget,
  oldestHistorySeam,
  type ThreadHistoryMeta,
} from "./threadHistoryMerge.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { makeThreadRequestsResolvedAnnouncer } from "./threadRequests.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  type EnvironmentThreadStatus,
} from "./threadState.ts";

const THREAD_SUBSCRIPTION_RETRY_DELAY = "250 millis";
const isGetThreadProjectionError = Schema.is(OrchestrationV2GetThreadProjectionError);

function statusWithoutLiveData(
  data: Option.Option<OrchestrationV2ThreadProjection>,
): EnvironmentThreadStatus {
  return Option.isSome(data) ? "cached" : "empty";
}

const THREAD_SYNC_ERROR = msg("Could not synchronize the thread.");
const HISTORY_LOAD_ERROR = msg("Could not load earlier activity.");
const WORK_HISTORY_CHANGED_ERROR = msg("Work history changed. Retry loading it.");
const THREAD_ERRORS: ReadonlySet<string> = new Set([
  THREAD_SYNC_ERROR,
  HISTORY_LOAD_ERROR,
  WORK_HISTORY_CHANGED_ERROR,
]);

/**
 * A thread or history error in the active language. Errors this module wrote translate;
 * messages from the server or another error stay as they are.
 * @public
 */
export function threadErrorText(error: string, resolve: M = mFallback): string {
  return THREAD_ERRORS.has(error) ? resolve(error) : error;
}

function formatThreadError(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : THREAD_SYNC_ERROR;
}

function formatHistoryError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return HISTORY_LOAD_ERROR;
}

function historyMetaFromSnapshot(snapshot: OrchestrationV2ThreadDetailSnapshot): ThreadHistoryMeta {
  const historyCursor = snapshot.historyCursor ?? null;
  const hasMoreHistory = snapshot.hasMoreHistory ?? false;
  const topSeam =
    historyCursor === null ? undefined : oldestHistorySeam(snapshot.projection.visibleTurnItems);
  return {
    historyCursor,
    ...(topSeam === undefined ? {} : { topSeam }),
    hasMoreHistory,
    loading: false,
    error: null,
    expanded: false,
    latestLocalTurnOrdinal: snapshot.latestLocalTurnOrdinal ?? null,
  };
}

function snapshotToPersist(
  snapshotSequence: number,
  projection: OrchestrationV2ThreadProjection,
  history: ThreadHistoryMeta,
  acceptsBoundedSnapshots: boolean,
): OrchestrationV2ThreadDetailSnapshot {
  // A complete bounded snapshot still proves paging support. Retain that evidence
  // so a thread that grows while closed can resume with a bounded fallback.
  if (acceptsBoundedSnapshots || history.hasMoreHistory || history.historyCursor !== null) {
    return {
      snapshotSequence,
      projection,
      historyCursor: history.historyCursor,
      hasMoreHistory: history.hasMoreHistory,
      latestLocalTurnOrdinal: history.latestLocalTurnOrdinal,
    };
  }
  return { snapshotSequence, projection };
}

function shouldPersistThread(
  thread: OrchestrationV2ThreadProjection,
  history: ThreadHistoryMeta,
): boolean {
  // After the user loads older pages the in-memory timeline can grow large.
  // Keep those expanded projections out of the monolithic cache.
  if (history.expanded) {
    return false;
  }
  return !thread.runs.some(
    (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
  );
}

function isTerminalWorkStatus(
  status: OrchestrationV2TurnItem["status"] | OrchestrationV2Subagent["status"],
): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function isSameTurnItemExecution(
  local: OrchestrationV2TurnItem,
  settled: OrchestrationV2TurnItem,
): boolean {
  if (local.type !== settled.type) return false;
  if (local.runId !== settled.runId) return false;
  if (local.providerTurnId !== null && local.providerTurnId !== settled.providerTurnId) {
    return false;
  }
  if (
    local.startedAt !== null &&
    (settled.startedAt === null || !DateTime.Equivalence(local.startedAt, settled.startedAt))
  ) {
    return false;
  }
  return true;
}

function canSettleTurnItem(
  local: OrchestrationV2TurnItem,
  settled: OrchestrationV2TurnItem,
): boolean {
  if (!isOrchestrationV2WorkActive(local.status)) return false;
  if (!isTerminalWorkStatus(settled.status)) return false;
  return isSameTurnItemExecution(local, settled);
}

function isStrictlyNewerTurnItemExecution(
  local: OrchestrationV2TurnItem,
  settled: OrchestrationV2TurnItem,
): boolean {
  return (
    local.startedAt !== null &&
    settled.startedAt !== null &&
    DateTime.isGreaterThan(local.startedAt, settled.startedAt)
  );
}

// Only still-active local copies from the same execution take the server's item: events
// applied meanwhile and reopened executions win, and inherited rows belong to another thread.
function settleTurnItems(
  threadId: ThreadIdType,
  projection: OrchestrationV2ThreadProjection,
  settled: ReadonlyMap<string, OrchestrationV2TurnItem>,
): OrchestrationV2ThreadProjection {
  return settleTurnItemsFromSources(threadId, projection, [settled]);
}

function settleTurnItemsFromSources(
  threadId: ThreadIdType,
  projection: OrchestrationV2ThreadProjection,
  sources: ReadonlyArray<ReadonlyMap<string, OrchestrationV2TurnItem>>,
): OrchestrationV2ThreadProjection {
  let nonEmpty = false;
  for (const source of sources) {
    if (source.size > 0) {
      nonEmpty = true;
      break;
    }
  }
  if (!nonEmpty) return projection;
  let changed = false;
  const settle = (item: OrchestrationV2TurnItem, id: string) => {
    if (!isOrchestrationV2WorkActive(item.status)) return item;
    for (const source of sources) {
      const server = source.get(id);
      if (server !== undefined && canSettleTurnItem(item, server)) {
        changed = true;
        return server;
      }
    }
    return item;
  };
  const turnItems = projection.turnItems.map((item) => settle(item, item.id));
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    if (row.sourceThreadId !== threadId) return row;
    const item = settle(row.item, row.sourceItemId);
    return item === row.item ? row : { ...row, item };
  });
  return changed ? { ...projection, turnItems, visibleTurnItems } : projection;
}

function deepEqualSnapshotValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (DateTime.isDateTime(left) || DateTime.isDateTime(right)) {
    return (
      DateTime.isDateTime(left) && DateTime.isDateTime(right) && DateTime.Equivalence(left, right)
    );
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < left.length; i += 1) {
      if (!deepEqualSnapshotValue(left[i], right[i])) return false;
    }
    return true;
  }
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  for (const key of keys) {
    if (!deepEqualSnapshotValue(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

function sameFullSnapshot(
  left: OrchestrationV2ThreadDetailSnapshot,
  right: OrchestrationV2ThreadDetailSnapshot,
): boolean {
  return deepEqualSnapshotValue(left, right);
}

function collectTerminalItems(
  threadId: ThreadIdType,
  projection: OrchestrationV2ThreadProjection,
): Map<string, OrchestrationV2TurnItem> {
  const terminal = new Map<string, OrchestrationV2TurnItem>();
  for (const item of projection.turnItems) {
    if (isTerminalWorkStatus(item.status)) terminal.set(item.id, item);
  }
  for (const row of projection.visibleTurnItems) {
    if (
      row.sourceThreadId === threadId &&
      isTerminalWorkStatus(row.item.status) &&
      !terminal.has(row.sourceItemId)
    ) {
      terminal.set(row.sourceItemId, row.item);
    }
  }
  return terminal;
}

function supersedesDifferentIncarnation(
  disk: OrchestrationV2ThreadDetailSnapshot,
  candidate: OrchestrationV2ThreadDetailSnapshot,
  authoritativeReplacement: boolean,
  invalidatedDisks: ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>,
): boolean {
  const diskCreatedAt = disk.projection.thread.createdAt;
  const candidateCreatedAt = candidate.projection.thread.createdAt;
  if (DateTime.isGreaterThan(candidateCreatedAt, diskCreatedAt)) return true;
  if (authoritativeReplacement && matchesAnyInvalidatedDisk(disk, candidate, invalidatedDisks)) {
    return true;
  }
  if (DateTime.isGreaterThan(diskCreatedAt, candidateCreatedAt)) return false;
  return authoritativeReplacement && candidate.snapshotSequence > disk.snapshotSequence;
}

function matchesAnyInvalidatedDisk(
  disk: OrchestrationV2ThreadDetailSnapshot,
  candidate: OrchestrationV2ThreadDetailSnapshot,
  invalidatedDisks: ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>,
): boolean {
  return invalidatedDisks.some(
    (inv) =>
      disk.snapshotSequence === inv.snapshotSequence &&
      sameFullSnapshot(disk, inv) &&
      !sameFullSnapshot(candidate, inv),
  );
}

function subagentLifecycleRank(status: OrchestrationV2Subagent["status"]): 0 | 1 | 2 {
  if (isTerminalWorkStatus(status)) return 2;
  if (isOrchestrationV2WorkActive(status)) return 1;
  return 0;
}

function mergeAdvancingSubagents(
  baseSubagents: ReadonlyArray<OrchestrationV2Subagent>,
  donorSubagents: ReadonlyArray<OrchestrationV2Subagent>,
): ReadonlyArray<OrchestrationV2Subagent> {
  if (baseSubagents.length === 0 || donorSubagents.length === 0) return baseSubagents;
  const donorById = new Map(donorSubagents.map((sub) => [sub.id, sub]));
  let changed = false;
  const merged = baseSubagents.map((baseSub) => {
    const donorSub = donorById.get(baseSub.id);
    if (donorSub === undefined || deepEqualSnapshotValue(donorSub, baseSub)) return baseSub;
    const isReopened =
      baseSub.runId !== donorSub.runId ||
      (baseSub.startedAt !== null &&
        (donorSub.startedAt === null ||
          !DateTime.Equivalence(baseSub.startedAt, donorSub.startedAt)));
    if (isReopened) return baseSub;
    const baseRank = subagentLifecycleRank(baseSub.status);
    const donorRank = subagentLifecycleRank(donorSub.status);
    if (donorRank < baseRank) return baseSub;
    if (donorRank > baseRank) {
      if (donorRank === 2 || DateTime.isGreaterThan(donorSub.updatedAt, baseSub.updatedAt)) {
        changed = true;
        return donorSub;
      }
      return baseSub;
    }
    if (DateTime.isGreaterThan(donorSub.updatedAt, baseSub.updatedAt)) {
      changed = true;
      return donorSub;
    }
    return baseSub;
  });
  return changed ? merged : baseSubagents;
}

function pickSameSequenceField<T>(
  diskValue: T,
  candidateValue: T,
  baselineValue: T | undefined,
  preferDiskOnTie: boolean,
): T {
  if (deepEqualSnapshotValue(diskValue, candidateValue)) return diskValue;
  if (baselineValue !== undefined) {
    const diskChanged = !deepEqualSnapshotValue(diskValue, baselineValue);
    const candidateChanged = !deepEqualSnapshotValue(candidateValue, baselineValue);
    if (diskChanged && !candidateChanged) return diskValue;
    if (candidateChanged && !diskChanged) return candidateValue;
  }
  return preferDiskOnTie ? diskValue : candidateValue;
}

function isSameSubagentExecution(
  left: OrchestrationV2Subagent,
  right: OrchestrationV2Subagent,
): boolean {
  return (
    left.runId === right.runId &&
    (left.startedAt === null ||
      right.startedAt === null ||
      DateTime.Equivalence(left.startedAt, right.startedAt))
  );
}

function pickNewerSubagent(
  diskSub: OrchestrationV2Subagent,
  candidateSub: OrchestrationV2Subagent,
  baselineSub: OrchestrationV2Subagent | undefined,
  ancestorSub: OrchestrationV2Subagent | undefined,
  alignedTurnItem: Extract<OrchestrationV2TurnItem, { type: "subagent" }> | undefined,
): OrchestrationV2Subagent {
  if (deepEqualSnapshotValue(diskSub, candidateSub)) return diskSub;
  if (baselineSub !== undefined) {
    const diskChanged = !deepEqualSnapshotValue(diskSub, baselineSub);
    const candidateChanged = !deepEqualSnapshotValue(candidateSub, baselineSub);
    if (diskChanged && !candidateChanged) return diskSub;
    if (candidateChanged && !diskChanged) return candidateSub;
  }
  const sameExecution = isSameSubagentExecution(diskSub, candidateSub);
  if (sameExecution) {
    const diskRank = subagentLifecycleRank(diskSub.status);
    const candidateRank = subagentLifecycleRank(candidateSub.status);
    if (diskRank > candidateRank) return diskSub;
    if (candidateRank > diskRank) return candidateSub;
  } else {
    const refSub = baselineSub ?? ancestorSub;
    if (refSub !== undefined) {
      const diskSameAsRef = isSameSubagentExecution(diskSub, refSub);
      const candidateSameAsRef = isSameSubagentExecution(candidateSub, refSub);
      if (diskSameAsRef && !candidateSameAsRef) return candidateSub;
      if (candidateSameAsRef && !diskSameAsRef) return diskSub;
    }
    if (alignedTurnItem !== undefined) {
      const matchesTurnItem = (sub: OrchestrationV2Subagent) =>
        sub.runId === alignedTurnItem.runId &&
        (sub.startedAt === null ||
          alignedTurnItem.startedAt === null ||
          DateTime.Equivalence(sub.startedAt, alignedTurnItem.startedAt));
      const diskMatches = matchesTurnItem(diskSub);
      const candidateMatches = matchesTurnItem(candidateSub);
      if (diskMatches && !candidateMatches) return diskSub;
      if (candidateMatches && !diskMatches) return candidateSub;
    }
  }
  if (DateTime.isGreaterThan(diskSub.updatedAt, candidateSub.updatedAt)) return diskSub;
  if (DateTime.isGreaterThan(candidateSub.updatedAt, diskSub.updatedAt)) return candidateSub;
  return candidateSub;
}

function mergeSameSequenceSubagents(
  diskSubagents: ReadonlyArray<OrchestrationV2Subagent>,
  candidateSubagents: ReadonlyArray<OrchestrationV2Subagent>,
  baselineSubagents: ReadonlyArray<OrchestrationV2Subagent> | undefined,
  ancestorSubagents: ReadonlyArray<OrchestrationV2Subagent> | undefined,
  mergedTurnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2Subagent> {
  const diskById = new Map(diskSubagents.map((sub) => [sub.id, sub]));
  const baselineById =
    baselineSubagents === undefined
      ? undefined
      : new Map(baselineSubagents.map((sub) => [sub.id, sub]));
  const ancestorById =
    ancestorSubagents === undefined
      ? undefined
      : new Map(ancestorSubagents.map((sub) => [sub.id, sub]));
  const subagentTurnItemById = new Map<
    string,
    Extract<OrchestrationV2TurnItem, { type: "subagent" }>
  >();
  for (const item of mergedTurnItems) {
    if (item.type === "subagent") subagentTurnItemById.set(item.subagentId, item);
  }
  const seen = new Set<string>();
  const merged: Array<OrchestrationV2Subagent> = [];
  for (const cand of candidateSubagents) {
    seen.add(cand.id);
    const diskSub = diskById.get(cand.id);
    merged.push(
      diskSub === undefined
        ? cand
        : pickNewerSubagent(
            diskSub,
            cand,
            baselineById?.get(cand.id),
            ancestorById?.get(cand.id),
            subagentTurnItemById.get(cand.id),
          ),
    );
  }
  for (const diskSub of diskSubagents) {
    if (seen.has(diskSub.id)) continue;
    if (baselineById === undefined || !baselineById.has(diskSub.id)) {
      merged.push(diskSub);
    }
  }
  return merged;
}

function historyWindowOf(snapshot: OrchestrationV2ThreadDetailSnapshot) {
  return {
    messages: snapshot.projection.messages,
    plans: snapshot.projection.plans,
    contextHandoffs: snapshot.projection.contextHandoffs,
    turnItems: snapshot.projection.turnItems,
    visibleTurnItems: snapshot.projection.visibleTurnItems,
    historyCursor: snapshot.historyCursor,
    hasMoreHistory: snapshot.hasMoreHistory,
    latestLocalTurnOrdinal: snapshot.latestLocalTurnOrdinal,
  };
}

function hasReopenedExecutionRelativeToBaseline(
  primary: OrchestrationV2ThreadProjection,
  other: OrchestrationV2ThreadProjection,
  baseline: OrchestrationV2ThreadProjection,
): boolean {
  const baseItemsById = new Map(baseline.turnItems.map((item) => [item.id, item]));
  const otherItemsById = new Map(other.turnItems.map((item) => [item.id, item]));
  for (const item of primary.turnItems) {
    const baseItem = baseItemsById.get(item.id);
    const otherItem = otherItemsById.get(item.id);
    if (
      baseItem !== undefined &&
      otherItem !== undefined &&
      !isSameTurnItemExecution(item, baseItem) &&
      isSameTurnItemExecution(otherItem, baseItem)
    ) {
      return true;
    }
  }
  const baseSubsById = new Map(baseline.subagents.map((sub) => [sub.id, sub]));
  const otherSubsById = new Map(other.subagents.map((sub) => [sub.id, sub]));
  for (const sub of primary.subagents) {
    const baseSub = baseSubsById.get(sub.id);
    const otherSub = otherSubsById.get(sub.id);
    if (
      baseSub !== undefined &&
      otherSub !== undefined &&
      !isSameSubagentExecution(sub, baseSub) &&
      isSameSubagentExecution(otherSub, baseSub)
    ) {
      return true;
    }
  }
  return false;
}

function mergeAuthoritativeSameSequenceSnapshot(
  threadId: ThreadIdType,
  existing: OrchestrationV2ThreadDetailSnapshot,
  candidate: OrchestrationV2ThreadDetailSnapshot,
  settledItems: ReadonlyMap<string, OrchestrationV2TurnItem>,
  baseline: OrchestrationV2ThreadDetailSnapshot | undefined,
  executionAncestor: OrchestrationV2ThreadDetailSnapshot | undefined = baseline,
): OrchestrationV2ThreadDetailSnapshot {
  const effectiveBaseline =
    baseline !== undefined &&
    baseline.snapshotSequence === existing.snapshotSequence &&
    DateTime.Equivalence(baseline.projection.thread.createdAt, existing.projection.thread.createdAt)
      ? baseline
      : undefined;
  const effectiveAncestor =
    effectiveBaseline ??
    (executionAncestor !== undefined &&
    executionAncestor.snapshotSequence <= existing.snapshotSequence &&
    DateTime.Equivalence(
      executionAncestor.projection.thread.createdAt,
      existing.projection.thread.createdAt,
    )
      ? executionAncestor
      : undefined);
  const preferDiskOnTie = DateTime.isGreaterThan(
    existing.projection.updatedAt,
    candidate.projection.updatedAt,
  );
  const baseProj = effectiveBaseline?.projection;
  const ancestorProj = effectiveAncestor?.projection;
  const existingProj = existing.projection;
  const candProj = candidate.projection;
  const diskReopened =
    ancestorProj !== undefined &&
    hasReopenedExecutionRelativeToBaseline(existingProj, candProj, ancestorProj);
  const candReopened =
    ancestorProj !== undefined &&
    hasReopenedExecutionRelativeToBaseline(candProj, existingProj, ancestorProj);
  const preferHistoryDisk = diskReopened !== candReopened ? diskReopened : preferDiskOnTie;
  const historyWindow = pickSameSequenceField(
    historyWindowOf(existing),
    historyWindowOf(candidate),
    effectiveBaseline === undefined ? undefined : historyWindowOf(effectiveBaseline),
    preferHistoryDisk,
  );
  let mergedTurnItems = historyWindow.turnItems;
  let mergedVisibleTurnItems = historyWindow.visibleTurnItems;
  if (ancestorProj !== undefined && diskReopened && candReopened) {
    const otherProj = historyWindow.turnItems === existingProj.turnItems ? candProj : existingProj;
    const baseById = new Map(ancestorProj.turnItems.map((item) => [item.id, item]));
    const otherById = new Map(otherProj.turnItems.map((item) => [item.id, item]));
    const reopenedOverrides = new Map<string, OrchestrationV2TurnItem>();
    for (const item of mergedTurnItems) {
      const baseItem = baseById.get(item.id);
      const otherItem = otherById.get(item.id);
      if (
        baseItem !== undefined &&
        otherItem !== undefined &&
        isSameTurnItemExecution(item, baseItem) &&
        !isSameTurnItemExecution(otherItem, baseItem)
      ) {
        reopenedOverrides.set(item.id, otherItem);
      }
    }
    if (reopenedOverrides.size > 0) {
      mergedTurnItems = mergedTurnItems.map((item) => reopenedOverrides.get(item.id) ?? item);
      mergedVisibleTurnItems = mergedVisibleTurnItems.map((row) => {
        if (row.sourceThreadId !== threadId) return row;
        const override = reopenedOverrides.get(row.sourceItemId);
        return override === undefined ? row : { ...row, item: override };
      });
    }
  }
  const mergedBaseProjection: OrchestrationV2ThreadProjection = {
    thread: pickSameSequenceField(
      existingProj.thread,
      candProj.thread,
      baseProj?.thread,
      DateTime.isGreaterThan(existingProj.thread.updatedAt, candProj.thread.updatedAt),
    ),
    runs: pickSameSequenceField(existingProj.runs, candProj.runs, baseProj?.runs, preferDiskOnTie),
    attempts: pickSameSequenceField(
      existingProj.attempts,
      candProj.attempts,
      baseProj?.attempts,
      preferDiskOnTie,
    ),
    nodes: pickSameSequenceField(
      existingProj.nodes,
      candProj.nodes,
      baseProj?.nodes,
      preferDiskOnTie,
    ),
    subagents: mergeSameSequenceSubagents(
      existingProj.subagents,
      candProj.subagents,
      baseProj?.subagents,
      ancestorProj?.subagents,
      mergedTurnItems,
    ),
    providerSessions: pickSameSequenceField(
      existingProj.providerSessions,
      candProj.providerSessions,
      baseProj?.providerSessions,
      preferDiskOnTie,
    ),
    providerThreads: pickSameSequenceField(
      existingProj.providerThreads,
      candProj.providerThreads,
      baseProj?.providerThreads,
      preferDiskOnTie,
    ),
    providerTurns: pickSameSequenceField(
      existingProj.providerTurns,
      candProj.providerTurns,
      baseProj?.providerTurns,
      preferDiskOnTie,
    ),
    runtimeRequests: pickSameSequenceField(
      existingProj.runtimeRequests,
      candProj.runtimeRequests,
      baseProj?.runtimeRequests,
      preferDiskOnTie,
    ),
    messages: historyWindow.messages,
    plans: historyWindow.plans,
    turnItems: mergedTurnItems,
    checkpointScopes: pickSameSequenceField(
      existingProj.checkpointScopes,
      candProj.checkpointScopes,
      baseProj?.checkpointScopes,
      preferDiskOnTie,
    ),
    checkpoints: pickSameSequenceField(
      existingProj.checkpoints,
      candProj.checkpoints,
      baseProj?.checkpoints,
      preferDiskOnTie,
    ),
    contextHandoffs: historyWindow.contextHandoffs,
    contextTransfers: pickSameSequenceField(
      existingProj.contextTransfers,
      candProj.contextTransfers,
      baseProj?.contextTransfers,
      preferDiskOnTie,
    ),
    visibleTurnItems: mergedVisibleTurnItems,
    updatedAt: preferHistoryDisk ? existingProj.updatedAt : candProj.updatedAt,
  };
  const projection = settleTurnItemsFromSources(threadId, mergedBaseProjection, [
    settledItems,
    collectTerminalItems(threadId, candProj),
    collectTerminalItems(threadId, existingProj),
  ]);
  return {
    snapshotSequence: candidate.snapshotSequence,
    projection,
    ...(historyWindow.historyCursor === undefined
      ? {}
      : { historyCursor: historyWindow.historyCursor }),
    ...(historyWindow.hasMoreHistory === undefined
      ? {}
      : { hasMoreHistory: historyWindow.hasMoreHistory }),
    ...(historyWindow.latestLocalTurnOrdinal === undefined
      ? {}
      : { latestLocalTurnOrdinal: historyWindow.latestLocalTurnOrdinal }),
  };
}

interface ThreadSnapshotMergePlan {
  readonly snapshot: OrchestrationV2ThreadDetailSnapshot;
  readonly ownedByCandidate: boolean;
}

function mergeThreadSnapshotForDisk(
  threadId: ThreadIdType,
  disk: Option.Option<OrchestrationV2ThreadDetailSnapshot>,
  candidate: OrchestrationV2ThreadDetailSnapshot,
  settledItems: ReadonlyMap<string, OrchestrationV2TurnItem>,
  authoritativeReplacement: boolean,
  invalidatedDisks: ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>,
  candidateOwned: boolean,
  candidateFromForeignDisk: boolean,
  ownedDiskBaselines: ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>,
): Option.Option<ThreadSnapshotMergePlan> {
  if (!candidateOwned) {
    if (Option.isNone(disk)) return Option.none();
    const existing = disk.value;
    if (
      !DateTime.Equivalence(
        existing.projection.thread.createdAt,
        candidate.projection.thread.createdAt,
      ) ||
      existing.snapshotSequence < candidate.snapshotSequence
    ) {
      return Option.none();
    }
    if (candidateFromForeignDisk) {
      if (settledItems.size === 0) return Option.none();
      const mergedProjection = settleTurnItems(threadId, existing.projection, settledItems);
      return mergedProjection === existing.projection
        ? Option.none()
        : Option.some({
            snapshot: { ...existing, projection: mergedProjection },
            ownedByCandidate: false,
          });
    }
    const mergedSubagents = mergeAdvancingSubagents(
      existing.projection.subagents,
      candidate.projection.subagents,
    );
    const existingWithSubagents =
      mergedSubagents === existing.projection.subagents
        ? existing.projection
        : { ...existing.projection, subagents: mergedSubagents };
    const mergedProjection = settleTurnItemsFromSources(threadId, existingWithSubagents, [
      collectTerminalItems(threadId, candidate.projection),
      settledItems,
    ]);
    return mergedProjection === existing.projection
      ? Option.none()
      : Option.some({
          snapshot: { ...existing, projection: mergedProjection },
          ownedByCandidate: false,
        });
  }
  if (Option.isNone(disk)) {
    const projection =
      settledItems.size === 0
        ? candidate.projection
        : settleTurnItems(threadId, candidate.projection, settledItems);
    return Option.some({
      snapshot: projection === candidate.projection ? candidate : { ...candidate, projection },
      ownedByCandidate: true,
    });
  }
  const existing = disk.value;
  if (
    !DateTime.Equivalence(
      existing.projection.thread.createdAt,
      candidate.projection.thread.createdAt,
    )
  ) {
    if (
      !supersedesDifferentIncarnation(
        existing,
        candidate,
        authoritativeReplacement,
        invalidatedDisks,
      )
    ) {
      return Option.none();
    }
    const projection =
      settledItems.size === 0
        ? candidate.projection
        : settleTurnItems(threadId, candidate.projection, settledItems);
    return Option.some({
      snapshot: projection === candidate.projection ? candidate : { ...candidate, projection },
      ownedByCandidate: true,
    });
  }
  if (
    authoritativeReplacement &&
    matchesAnyInvalidatedDisk(existing, candidate, invalidatedDisks)
  ) {
    const projection =
      settledItems.size === 0
        ? candidate.projection
        : settleTurnItems(threadId, candidate.projection, settledItems);
    return Option.some({
      snapshot: projection === candidate.projection ? candidate : { ...candidate, projection },
      ownedByCandidate: true,
    });
  }
  if (candidate.snapshotSequence > existing.snapshotSequence) {
    const mergedSubagents = mergeAdvancingSubagents(
      candidate.projection.subagents,
      existing.projection.subagents,
    );
    const candidateWithSubagents =
      mergedSubagents === candidate.projection.subagents
        ? candidate.projection
        : { ...candidate.projection, subagents: mergedSubagents };
    const projection = settleTurnItemsFromSources(threadId, candidateWithSubagents, [
      settledItems,
      collectTerminalItems(threadId, existing.projection),
    ]);
    return Option.some({
      snapshot: projection === candidate.projection ? candidate : { ...candidate, projection },
      ownedByCandidate: true,
    });
  }
  if (existing.snapshotSequence === candidate.snapshotSequence && authoritativeReplacement) {
    const sameSeqBaseline = invalidatedDisks.find(
      (inv) =>
        inv.snapshotSequence === existing.snapshotSequence &&
        DateTime.Equivalence(inv.projection.thread.createdAt, existing.projection.thread.createdAt),
    );
    let executionAncestor = sameSeqBaseline;
    if (executionAncestor === undefined) {
      for (const inv of invalidatedDisks) {
        if (
          inv.snapshotSequence <= existing.snapshotSequence &&
          DateTime.Equivalence(
            inv.projection.thread.createdAt,
            existing.projection.thread.createdAt,
          ) &&
          (executionAncestor === undefined ||
            inv.snapshotSequence > executionAncestor.snapshotSequence)
        ) {
          executionAncestor = inv;
        }
      }
    }
    const next = mergeAuthoritativeSameSequenceSnapshot(
      threadId,
      existing,
      candidate,
      settledItems,
      sameSeqBaseline,
      executionAncestor,
    );
    return sameFullSnapshot(existing, next)
      ? Option.none()
      : Option.some({ snapshot: next, ownedByCandidate: true });
  }
  const mergedSubagents = mergeAdvancingSubagents(
    existing.projection.subagents,
    candidate.projection.subagents,
  );
  const existingWithSubagents =
    mergedSubagents === existing.projection.subagents
      ? existing.projection
      : { ...existing.projection, subagents: mergedSubagents };
  const mergedProjection = settleTurnItemsFromSources(threadId, existingWithSubagents, [
    collectTerminalItems(threadId, candidate.projection),
    settledItems,
  ]);
  if (mergedProjection === existing.projection) return Option.none();
  const ownedByCandidate = ownedDiskBaselines.some(
    (owned) =>
      existing.snapshotSequence === owned.snapshotSequence && sameFullSnapshot(existing, owned),
  );
  return Option.some({
    snapshot: { ...existing, projection: mergedProjection },
    ownedByCandidate,
  });
}

interface InFlightCacheWrite {
  snapshot: OrchestrationV2ThreadDetailSnapshot;
  attemptedSnapshot?: OrchestrationV2ThreadDetailSnapshot | undefined;
  committedSnapshot?: OrchestrationV2ThreadDetailSnapshot;
  done: boolean;
  readonly finished: Deferred.Deferred<void>;
}

interface PendingStopRepair {
  readonly snapshot: OrchestrationV2ThreadDetailSnapshot;
  readonly settledItems: Map<string, OrchestrationV2TurnItem>;
  readonly ownedByClient?: boolean;
  saved: boolean;
  persistedSnapshot?: OrchestrationV2ThreadDetailSnapshot;
  committedSnapshot?: OrchestrationV2ThreadDetailSnapshot;
  inFlight: Deferred.Deferred<boolean> | undefined;
}

interface PendingFinalizerSave {
  readonly snapshot: OrchestrationV2ThreadDetailSnapshot;
  readonly settledItems: Map<string, OrchestrationV2TurnItem>;
  ownedByClient?: boolean;
  saved: boolean;
  persistedSnapshot?: OrchestrationV2ThreadDetailSnapshot;
  committedSnapshot?: OrchestrationV2ThreadDetailSnapshot;
  inFlight: Deferred.Deferred<boolean> | undefined;
}

interface ForeignRepairFloor {
  readonly createdAt: DateTime.Utc;
  readonly snapshotSequence: number;
}

function isAtOrBelowForeignFloor(
  floor: ForeignRepairFloor | undefined,
  createdAt: DateTime.Utc,
  snapshotSequence: number,
): boolean {
  if (floor === undefined) return false;
  if (DateTime.isLessThan(createdAt, floor.createdAt)) return true;
  if (DateTime.isGreaterThan(createdAt, floor.createdAt)) return false;
  return snapshotSequence <= floor.snapshotSequence;
}

interface ThreadResumeSnapshot {
  readonly state: EnvironmentThreadState;
  readonly sequence: number;
  readonly persisted: boolean;
  readonly acceptsBoundedSnapshots?: boolean;
  readonly pendingRepair?: PendingStopRepair;
  readonly pendingFinalizerSave?: PendingFinalizerSave;
  readonly repairBaseline?: OrchestrationV2ThreadDetailSnapshot;
  readonly lastKnownDisk?: OrchestrationV2ThreadDetailSnapshot;
  readonly foreignRepairFloor?: ForeignRepairFloor;
  readonly invalidatedDisks?: ReadonlyArray<OrchestrationV2ThreadDetailSnapshot>;
  readonly invalidatedWrites?: ReadonlyArray<InFlightCacheWrite>;
  readonly authoritativeReplacement?: boolean;
  readonly unpersistedSettledItems?: ReadonlyMap<string, OrchestrationV2TurnItem>;
  readonly supersededByStopExecution?: ReadonlyMap<string, OrchestrationV2TurnItem>;
}

interface ThreadResumeCache {
  snapshot: ThreadResumeSnapshot | undefined;
  owner: object | undefined;
}

const resumeCacheInFlightWrites = new WeakMap<ThreadResumeCache, Set<InFlightCacheWrite>>();
const resumeCacheUncertainSnapshots = new WeakMap<
  ThreadResumeCache,
  Set<OrchestrationV2ThreadDetailSnapshot>
>();

function sharedInFlightWritesFor(resumeCache: ThreadResumeCache): Set<InFlightCacheWrite> {
  let writes = resumeCacheInFlightWrites.get(resumeCache);
  if (writes === undefined) {
    writes = new Set();
    resumeCacheInFlightWrites.set(resumeCache, writes);
  }
  return writes;
}

function sharedUncertainSnapshotsFor(
  resumeCache: ThreadResumeCache,
): Set<OrchestrationV2ThreadDetailSnapshot> {
  let snapshots = resumeCacheUncertainSnapshots.get(resumeCache);
  if (snapshots === undefined) {
    snapshots = new Set();
    resumeCacheUncertainSnapshots.set(resumeCache, snapshots);
  }
  return snapshots;
}

function matchesThreadSnapshot(
  current: ThreadResumeSnapshot,
  projection: OrchestrationV2ThreadProjection | null,
  sequence: number,
  history: Pick<ThreadHistoryMeta, "historyCursor" | "hasMoreHistory" | "latestLocalTurnOrdinal">,
): boolean {
  if (current.sequence !== sequence || Option.getOrNull(current.state.data) !== projection)
    return false;
  const currentHistory = current.state.history;
  return (
    currentHistory.historyCursor === history.historyCursor &&
    currentHistory.hasMoreHistory === history.hasMoreHistory &&
    (!(history.hasMoreHistory || history.historyCursor !== null) ||
      currentHistory.latestLocalTurnOrdinal === history.latestLocalTurnOrdinal)
  );
}

function cachedThreadState(value: EnvironmentThreadState): EnvironmentThreadState {
  return {
    ...value,
    data: Option.map(value.data, restoreCachedProjectionVisibility),
    status:
      value.status === "deleted" || (value.status === "live" && Option.isSome(value.data))
        ? value.status
        : statusWithoutLiveData(value.data),
    error: Option.none(),
    history: { ...value.history, loading: false, error: null },
  };
}

function hasMissingPendingQuestionCard(projection: OrchestrationV2ThreadProjection): boolean {
  const pending = new Set(
    projection.runtimeRequests
      .filter((request) => request.kind === "user_input" && request.status === "pending")
      .map((request) => request.id),
  );
  if (pending.size === 0) return false;
  for (const item of projection.turnItems) {
    if (item.type === "user_input_request") pending.delete(item.requestId);
    if (pending.size === 0) return false;
  }
  return true;
}

export const makeEnvironmentThreadState = Effect.fn("EnvironmentThreadState.make")(function* (
  threadId: ThreadIdType,
  resumeCache?: ThreadResumeCache,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const snapshotLoader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader;
  const historyController = yield* Effect.serviceOption(
    ThreadHistoryController.ThreadHistoryController,
  );
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const dpopSigner = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const environmentId = supervisor.target.environmentId;
  const candidate = resumeCache?.snapshot;
  const retained =
    candidate &&
    Option.isSome(candidate.state.data) &&
    hasMissingPendingQuestionCard(candidate.state.data.value)
      ? undefined
      : candidate;
  const owner = {};
  const inheritedSharedWrites = new Set<InFlightCacheWrite>(
    resumeCache === undefined ? [] : sharedInFlightWritesFor(resumeCache),
  );
  if (resumeCache) resumeCache.owner = owner;
  const loaded =
    retained === undefined
      ? yield* cache.loadThread(environmentId, threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached thread.").pipe(
              Effect.annotateLogs({
                environmentId,
                threadId,
                error: error.message,
              }),
              Effect.as(Option.none<OrchestrationV2ThreadDetailSnapshot>()),
            ),
          ),
        )
      : Option.none<OrchestrationV2ThreadDetailSnapshot>();
  // Old bounded caches can omit a pending question's card; replay alone cannot restore it.
  const cached = Option.filter(
    loaded,
    (snapshot) => !hasMissingPendingQuestionCard(snapshot.projection),
  );
  const cachedThread = Option.map(cached, (snapshot) =>
    restoreCachedProjectionVisibility(snapshot.projection),
  );
  // Seed the resume cursor from the cached snapshot so a warm cache can catch up
  // via `afterSequence` instead of re-downloading the full thread body.
  const initialSequence =
    retained?.sequence ??
    Option.match(cached, { onNone: () => 0, onSome: (snapshot) => snapshot.snapshotSequence });
  const initialState: EnvironmentThreadState = retained
    ? cachedThreadState(retained.state)
    : {
        data: cachedThread,
        status: statusWithoutLiveData(cachedThread),
        error: Option.none(),
        history: Option.match(cached, {
          onNone: () => EMPTY_THREAD_HISTORY_META,
          onSome: historyMetaFromSnapshot,
        }),
        sequence: initialSequence,
      };
  const state = yield* SubscriptionRef.make(initialState);
  const canLoadHistory = Option.isSome(httpClient) && Option.isSome(historyController);
  const acceptsBoundedSocketSnapshots = yield* Ref.make(canLoadHistory);
  const lastSequence = yield* SubscriptionRef.make(initialSequence);
  const inheritedRepair =
    retained?.pendingRepair !== undefined && !retained.pendingRepair.saved
      ? retained.pendingRepair
      : undefined;
  const inheritedFinalizerSave =
    retained?.pendingFinalizerSave !== undefined && !retained.pendingFinalizerSave.saved
      ? retained.pendingFinalizerSave
      : undefined;
  const inheritedSaveCompleted =
    (retained?.pendingFinalizerSave?.saved === true &&
      retained.pendingFinalizerSave.ownedByClient !== false) ||
    (retained?.pendingRepair?.saved === true && retained.pendingRepair.ownedByClient !== false);
  const initialLastKnownDisk =
    retained?.pendingFinalizerSave?.saved === true
      ? (retained.pendingFinalizerSave.committedSnapshot ??
        retained.lastKnownDisk ??
        Option.getOrUndefined(cached))
      : retained?.pendingRepair?.saved === true
        ? (retained.pendingRepair.committedSnapshot ??
          retained.lastKnownDisk ??
          Option.getOrUndefined(cached))
        : (retained?.lastKnownDisk ?? Option.getOrUndefined(cached));
  const initialInvalidatedDisks: Array<OrchestrationV2ThreadDetailSnapshot> = inheritedSaveCompleted
    ? []
    : [...(retained?.invalidatedDisks ?? [])];
  const initialInvalidatedWrites = new Set<InFlightCacheWrite>();
  if (!inheritedSaveCompleted && retained?.invalidatedWrites !== undefined) {
    for (const write of retained.invalidatedWrites) {
      if (
        write.committedSnapshot !== undefined &&
        !initialInvalidatedDisks.some(
          (existing) =>
            existing.snapshotSequence === write.committedSnapshot!.snapshotSequence &&
            sameFullSnapshot(existing, write.committedSnapshot!),
        )
      ) {
        initialInvalidatedDisks.push(write.committedSnapshot);
      }
      if (!write.done) initialInvalidatedWrites.add(write);
    }
  }
  const initialForeignRepairFloor = retained?.foreignRepairFloor;
  const initialAuthoritativeReplacement = inheritedSaveCompleted
    ? false
    : retained?.authoritativeReplacement === true;
  const initialRepairBaselineSnapshot =
    inheritedRepair !== undefined
      ? undefined
      : inheritedFinalizerSave !== undefined
        ? inheritedFinalizerSave.snapshot
        : retained?.repairBaseline;
  const initialUnpersistedSettledItems = new Map<string, OrchestrationV2TurnItem>();
  const initialSupersededByStopExecution = new Map<string, OrchestrationV2TurnItem>(
    retained?.supersededByStopExecution ?? [],
  );
  if (retained?.unpersistedSettledItems !== undefined) {
    for (const [id, item] of retained.unpersistedSettledItems) {
      initialUnpersistedSettledItems.set(id, item);
    }
  }
  if (inheritedRepair !== undefined) {
    for (const [id, item] of inheritedRepair.settledItems) {
      initialUnpersistedSettledItems.set(id, item);
    }
  }
  if (inheritedFinalizerSave !== undefined) {
    for (const [id, item] of inheritedFinalizerSave.settledItems) {
      initialUnpersistedSettledItems.set(id, item);
    }
  }
  const hasPresentUnsettledItem = (
    persistedSnapshot: OrchestrationV2ThreadDetailSnapshot | undefined,
    id: string,
    item: OrchestrationV2TurnItem,
  ): boolean => {
    if (persistedSnapshot === undefined) return false;
    const found =
      persistedSnapshot.projection.turnItems.find((candidate) => candidate.id === id) ??
      persistedSnapshot.projection.visibleTurnItems.find(
        (row) => row.sourceThreadId === threadId && row.sourceItemId === id,
      )?.item;
    if (found === undefined) return false;
    return !isTerminalWorkStatus(found.status) || !isSameTurnItemExecution(found, item);
  };
  const pruneSavedInitialSettlements = (
    settled: ReadonlyMap<string, OrchestrationV2TurnItem>,
    persistedSnapshot: OrchestrationV2ThreadDetailSnapshot | undefined,
    ownedByClient: boolean | undefined,
  ) => {
    const persistedTerminal =
      persistedSnapshot === undefined
        ? undefined
        : collectTerminalItems(threadId, persistedSnapshot.projection);
    for (const [id, item] of settled) {
      if (initialUnpersistedSettledItems.get(id) !== item) continue;
      const persistedItem = persistedTerminal?.get(id);
      const actuallyPersisted =
        persistedItem !== undefined && isSameTurnItemExecution(persistedItem, item);
      if (
        (initialSupersededByStopExecution.has(id) && !actuallyPersisted) ||
        (ownedByClient !== false && hasPresentUnsettledItem(persistedSnapshot, id, item))
      ) {
        continue;
      }
      initialUnpersistedSettledItems.delete(id);
    }
  };
  if (retained?.pendingRepair?.saved === true) {
    pruneSavedInitialSettlements(
      retained.pendingRepair.settledItems,
      retained.pendingRepair.persistedSnapshot,
      retained.pendingRepair.ownedByClient,
    );
  }
  if (retained?.pendingFinalizerSave?.saved === true) {
    pruneSavedInitialSettlements(
      retained.pendingFinalizerSave.settledItems,
      retained.pendingFinalizerSave.persistedSnapshot,
      retained.pendingFinalizerSave.ownedByClient,
    );
  }
  let committed: ThreadResumeSnapshot = {
    state: initialState,
    sequence: initialSequence,
    persisted: retained?.persisted ?? Option.isSome(cached),
    acceptsBoundedSnapshots: canLoadHistory,
    ...(inheritedRepair === undefined ? {} : { pendingRepair: inheritedRepair }),
    ...(inheritedFinalizerSave === undefined
      ? {}
      : { pendingFinalizerSave: inheritedFinalizerSave }),
    ...(initialRepairBaselineSnapshot === undefined
      ? {}
      : { repairBaseline: initialRepairBaselineSnapshot }),
    ...(initialLastKnownDisk === undefined ? {} : { lastKnownDisk: initialLastKnownDisk }),
    ...(initialForeignRepairFloor === undefined
      ? {}
      : { foreignRepairFloor: initialForeignRepairFloor }),
    ...(initialInvalidatedDisks.length === 0
      ? {}
      : { invalidatedDisks: [...initialInvalidatedDisks] }),
    ...(initialInvalidatedWrites.size === 0
      ? {}
      : { invalidatedWrites: [...initialInvalidatedWrites] }),
    ...(initialAuthoritativeReplacement ? { authoritativeReplacement: true } : {}),
    ...(initialUnpersistedSettledItems.size === 0
      ? {}
      : { unpersistedSettledItems: new Map(initialUnpersistedSettledItems) }),
    ...(initialSupersededByStopExecution.size === 0
      ? {}
      : { supersededByStopExecution: new Map(initialSupersededByStopExecution) }),
  };
  if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
  const awaitingCompletion = yield* Ref.make(false);
  const applyLock = yield* Semaphore.make(1);
  // Save only completed data/cursor updates. A canceled scope must not cache
  // a cursor whose event has not reached the data yet.
  const announceRequests = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
  const removePersistedSettlements = (
    persisted: ReadonlyMap<string, OrchestrationV2TurnItem> | undefined,
    persistedSnapshot: OrchestrationV2ThreadDetailSnapshot | undefined,
    ownedByClient: boolean | undefined,
  ) => {
    if (persisted === undefined || persisted.size === 0) return;
    const persistedTerminal =
      persistedSnapshot === undefined
        ? undefined
        : collectTerminalItems(threadId, persistedSnapshot.projection);
    for (const [id, item] of persisted) {
      if (unpersistedSettledItems.get(id) !== item) continue;
      const persistedItem = persistedTerminal?.get(id);
      const actuallyPersisted =
        persistedItem !== undefined && isSameTurnItemExecution(persistedItem, item);
      if (
        (supersededByStopExecution.has(id) && !actuallyPersisted) ||
        (ownedByClient !== false && hasPresentUnsettledItem(persistedSnapshot, id, item))
      ) {
        continue;
      }
      unpersistedSettledItems.delete(id);
    }
  };
  let syncedInheritedFinalizerSave = false;
  let syncedInheritedRepairSave = false;
  const syncInheritedSaveState = () => {
    if (persistGeneration !== 0) return;
    if (!syncedInheritedRepairSave && inheritedRepair?.saved === true) {
      syncedInheritedRepairSave = true;
      if (inheritedRepair.ownedByClient !== false) {
        invalidatedDisks = [];
        invalidatedWrites.clear();
        authoritativeReplacement = false;
        if (inheritedRepair.committedSnapshot !== undefined) {
          lastKnownDisk = inheritedRepair.committedSnapshot;
        }
      }
      removePersistedSettlements(
        inheritedRepair.settledItems,
        inheritedRepair.persistedSnapshot,
        inheritedRepair.ownedByClient,
      );
    }
    const completedFinalizerSave =
      pendingFinalizerSave?.saved === true
        ? pendingFinalizerSave
        : !syncedInheritedFinalizerSave && inheritedFinalizerSave?.saved === true
          ? inheritedFinalizerSave
          : undefined;
    if (completedFinalizerSave !== undefined) {
      if (completedFinalizerSave === inheritedFinalizerSave) {
        syncedInheritedFinalizerSave = true;
      }
      if (completedFinalizerSave.ownedByClient !== false) {
        invalidatedDisks = [];
        invalidatedWrites.clear();
        authoritativeReplacement = false;
        if (completedFinalizerSave.committedSnapshot !== undefined) {
          lastKnownDisk = completedFinalizerSave.committedSnapshot;
        }
      }
      removePersistedSettlements(
        completedFinalizerSave.settledItems,
        completedFinalizerSave.persistedSnapshot,
        completedFinalizerSave.ownedByClient,
      );
      if (pendingFinalizerSave === completedFinalizerSave) {
        pendingFinalizerSave = undefined;
      }
      if (repairBaseline?.snapshot === completedFinalizerSave.snapshot) {
        repairBaseline = undefined;
      }
      savedSnapshot = completedFinalizerSave.snapshot;
      if (
        queuedPersist === undefined &&
        unpersistedSettledItems.size === 0 &&
        matchesThreadSnapshot(
          committed,
          completedFinalizerSave.snapshot.projection,
          completedFinalizerSave.snapshot.snapshotSequence,
          historyMetaFromSnapshot(completedFinalizerSave.snapshot),
        )
      ) {
        committed = {
          state: committed.state,
          sequence: committed.sequence,
          persisted: true,
          ...(committed.acceptsBoundedSnapshots === undefined
            ? {}
            : { acceptsBoundedSnapshots: committed.acceptsBoundedSnapshots }),
          ...(lastKnownDisk === undefined ? {} : { lastKnownDisk }),
          ...(foreignRepairFloor === undefined ? {} : { foreignRepairFloor }),
        };
        if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
      }
    }
  };
  const retainedPersistenceFields = (status: EnvironmentThreadState["status"]) => {
    if (status === "deleted") return {};
    syncInheritedSaveState();
    syncInvalidatedWrites();
    const pendingRepair =
      queuedPersist !== undefined &&
      queuedPersist.generation === persistGeneration &&
      queuedPersist.repair !== undefined &&
      !queuedPersist.repair.saved
        ? queuedPersist.repair
        : undefined;
    const activeFinalizerSave =
      pendingFinalizerSave !== undefined && !pendingFinalizerSave.saved
        ? pendingFinalizerSave
        : undefined;
    const activeQueuedSnapshot =
      queuedPersist !== undefined &&
      queuedPersist.generation === persistGeneration &&
      queuedPersist.repair === undefined
        ? queuedPersist.snapshot
        : undefined;
    const retainedRepairBaseline =
      pendingRepair !== undefined
        ? undefined
        : activeFinalizerSave !== undefined
          ? activeFinalizerSave.snapshot
          : (activeQueuedSnapshot ??
            (repairBaseline?.generation === persistGeneration
              ? repairBaseline.snapshot
              : undefined));
    return {
      ...(pendingRepair === undefined ? {} : { pendingRepair }),
      ...(activeFinalizerSave === undefined ? {} : { pendingFinalizerSave: activeFinalizerSave }),
      ...(retainedRepairBaseline === undefined ? {} : { repairBaseline: retainedRepairBaseline }),
      ...(lastKnownDisk === undefined ? {} : { lastKnownDisk }),
      ...(foreignRepairFloor === undefined ? {} : { foreignRepairFloor }),
      ...(invalidatedDisks.length === 0 ? {} : { invalidatedDisks: [...invalidatedDisks] }),
      ...(invalidatedWrites.size === 0 ? {} : { invalidatedWrites: [...invalidatedWrites] }),
      ...(authoritativeReplacement ? { authoritativeReplacement: true } : {}),
      ...(unpersistedSettledItems.size === 0
        ? {}
        : { unpersistedSettledItems: new Map(unpersistedSettledItems) }),
      ...(supersededByStopExecution.size === 0
        ? {}
        : { supersededByStopExecution: new Map(supersededByStopExecution) }),
    };
  };
  const syncRetainedPersistence = () => {
    syncInheritedSaveState();
    committed = {
      state: committed.state,
      sequence: committed.sequence,
      persisted: committed.persisted,
      ...(committed.acceptsBoundedSnapshots === undefined
        ? {}
        : { acceptsBoundedSnapshots: committed.acceptsBoundedSnapshots }),
      ...retainedPersistenceFields(committed.state.status),
    };
    if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
  };
  const remember = Effect.gen(function* () {
    syncInheritedSaveState();
    const current = yield* SubscriptionRef.get(state);
    if ((confirmedDeletionRecovery || restoringDeleted) && current.status === "deleted") return;
    const sequence = yield* SubscriptionRef.get(lastSequence);
    // Only a synchronized projection from the scope that owns the thread is
    // authoritative: a cached one can predate a request the user already has
    // drafts for, and a superseded scope can lag its successor.
    const owns = resumeCache === undefined || resumeCache.owner === owner;
    if (owns && current.status === "deleted") announceRequests([]);
    else if (owns && current.status === "live" && Option.isSome(current.data))
      announceRequests(current.data.value.runtimeRequests);
    const persisted =
      committed.persisted &&
      matchesThreadSnapshot(committed, Option.getOrNull(current.data), sequence, current.history);
    committed = {
      state: current,
      sequence,
      acceptsBoundedSnapshots: yield* Ref.get(acceptsBoundedSocketSnapshots),
      persisted,
      ...retainedPersistenceFields(current.status),
    };
    if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
  });
  interface PendingPersist {
    readonly generation: number;
    readonly snapshot: OrchestrationV2ThreadDetailSnapshot;
    readonly settledItems?: Map<string, OrchestrationV2TurnItem>;
    readonly repair?: PendingStopRepair;
  }
  let deletionGeneration = 0;
  let rollbackGeneration = 0;
  let persistGeneration = 0;
  let lastKnownDisk: OrchestrationV2ThreadDetailSnapshot | undefined = initialLastKnownDisk;
  let foreignRepairFloor: ForeignRepairFloor | undefined = initialForeignRepairFloor;
  let invalidatedDisks: Array<OrchestrationV2ThreadDetailSnapshot> = initialInvalidatedDisks;
  const invalidatedWrites = initialInvalidatedWrites;
  const inFlightLocalWrites = new Set<InFlightCacheWrite>();
  const uncertainCommittedSnapshots = new Set<OrchestrationV2ThreadDetailSnapshot>();
  let authoritativeReplacement = initialAuthoritativeReplacement;
  let pendingFinalizerSave: PendingFinalizerSave | undefined = inheritedFinalizerSave;
  let inheritedInFlight: Deferred.Deferred<boolean> | undefined =
    inheritedRepair?.inFlight ?? inheritedFinalizerSave?.inFlight;
  const unpersistedSettledItems = initialUnpersistedSettledItems;
  const reconciledSettledItems = new Map<string, OrchestrationV2TurnItem>(
    initialUnpersistedSettledItems,
  );
  const supersededByStopExecution = initialSupersededByStopExecution;
  const persistence = yield* Queue.sliding<PendingPersist>(1);
  let queuedPersist: PendingPersist | undefined =
    inheritedRepair !== undefined
      ? {
          generation: persistGeneration,
          snapshot: inheritedRepair.snapshot,
          settledItems: inheritedRepair.settledItems,
          repair: inheritedRepair,
        }
      : Option.match(cached, {
          onNone: () => undefined,
          onSome: (snapshot) => ({ generation: persistGeneration, snapshot }),
        });
  let repairBaseline: PendingPersist | undefined =
    initialRepairBaselineSnapshot === undefined
      ? undefined
      : { generation: persistGeneration, snapshot: initialRepairBaselineSnapshot };
  let savedSnapshot = inheritedRepair !== undefined ? undefined : queuedPersist?.snapshot;
  const currentOwnedDiskBaselines = (): ReadonlyArray<OrchestrationV2ThreadDetailSnapshot> => {
    const baselines: Array<OrchestrationV2ThreadDetailSnapshot> = [];
    if (lastKnownDisk !== undefined) baselines.push(lastKnownDisk);
    for (const snap of uncertainCommittedSnapshots) baselines.push(snap);
    if (resumeCache !== undefined) {
      for (const snap of sharedUncertainSnapshotsFor(resumeCache)) baselines.push(snap);
    }
    return baselines;
  };
  const isOwnedDiskSnapshot = (disk: OrchestrationV2ThreadDetailSnapshot): boolean =>
    currentOwnedDiskBaselines().some(
      (owned) => disk.snapshotSequence === owned.snapshotSequence && sameFullSnapshot(disk, owned),
    );
  const noteForeignRepairFloor = (foreign: OrchestrationV2ThreadDetailSnapshot): boolean => {
    const floorCreatedAt = foreign.projection.thread.createdAt;
    if (!isAtOrBelowForeignFloor(foreignRepairFloor, floorCreatedAt, foreign.snapshotSequence)) {
      foreignRepairFloor = {
        createdAt: floorCreatedAt,
        snapshotSequence: foreign.snapshotSequence,
      };
      syncRetainedPersistence();
      return true;
    }
    return false;
  };
  const resolveFreshestRepairBaseline = Effect.fnUntraced(function* (
    fallback: OrchestrationV2ThreadDetailSnapshot | undefined,
    fallbackOwned: boolean,
    expectedCreatedAt: DateTime.Utc,
  ): Effect.fn.Return<
    | {
        readonly snapshot: OrchestrationV2ThreadDetailSnapshot;
        readonly ownedByClient: boolean;
      }
    | undefined
  > {
    syncInheritedSaveState();
    syncInvalidatedWrites();
    const disk = Option.getOrUndefined(
      yield* cache
        .loadThread(environmentId, threadId)
        .pipe(Effect.orElseSucceed(() => Option.none())),
    );
    const validFallback =
      fallback !== undefined &&
      DateTime.Equivalence(fallback.projection.thread.createdAt, expectedCreatedAt)
        ? fallback
        : undefined;
    if (disk === undefined) {
      return validFallback === undefined
        ? undefined
        : { snapshot: validFallback, ownedByClient: fallbackOwned };
    }
    if (!DateTime.Equivalence(disk.projection.thread.createdAt, expectedCreatedAt)) {
      if (validFallback === undefined) return undefined;
      return supersedesDifferentIncarnation(
        disk,
        validFallback,
        authoritativeReplacement && fallbackOwned,
        invalidatedDisks,
      )
        ? { snapshot: validFallback, ownedByClient: fallbackOwned }
        : undefined;
    }
    if (validFallback === undefined) {
      return invalidatedDisks.some(
        (inv) => disk.snapshotSequence === inv.snapshotSequence && sameFullSnapshot(disk, inv),
      )
        ? undefined
        : { snapshot: disk, ownedByClient: isOwnedDiskSnapshot(disk) };
    }
    if (validFallback.snapshotSequence > disk.snapshotSequence) {
      return { snapshot: validFallback, ownedByClient: fallbackOwned };
    }
    if (
      validFallback.snapshotSequence === disk.snapshotSequence &&
      authoritativeReplacement &&
      fallbackOwned
    ) {
      return { snapshot: validFallback, ownedByClient: true };
    }
    if (
      authoritativeReplacement &&
      fallbackOwned &&
      matchesAnyInvalidatedDisk(disk, validFallback, invalidatedDisks)
    ) {
      return { snapshot: validFallback, ownedByClient: true };
    }
    return { snapshot: disk, ownedByClient: isOwnedDiskSnapshot(disk) };
  });
  const recordInvalidatedDisk = (snapshot: OrchestrationV2ThreadDetailSnapshot) => {
    if (
      !invalidatedDisks.some(
        (existing) =>
          existing.snapshotSequence === snapshot.snapshotSequence &&
          sameFullSnapshot(existing, snapshot),
      )
    ) {
      invalidatedDisks.push(snapshot);
    }
  };
  const syncInvalidatedWrites = () => {
    for (const write of invalidatedWrites) {
      if (write.committedSnapshot !== undefined) {
        recordInvalidatedDisk(write.committedSnapshot);
      }
      if (write.done) {
        invalidatedWrites.delete(write);
      }
    }
  };
  const applyReplacementSettlements = Effect.fnUntraced(function* (
    incomingProjection: OrchestrationV2ThreadProjection,
    incomingSequence: number,
  ) {
    const previous = yield* SubscriptionRef.get(state);
    const previousSequence = yield* SubscriptionRef.get(lastSequence);
    if (
      previous.status === "deleted" ||
      Option.isNone(previous.data) ||
      incomingSequence < previousSequence ||
      !DateTime.Equivalence(
        previous.data.value.thread.createdAt,
        incomingProjection.thread.createdAt,
      )
    ) {
      if (previous.status !== "deleted" && Option.isSome(previous.data)) {
        rollbackGeneration += 1;
      }
      reconciledSettledItems.clear();
      supersededByStopExecution.clear();
      return {
        projection: incomingProjection,
        preserveSettlements: new Map<string, OrchestrationV2TurnItem>(),
      };
    }
    const preserveSettlements = new Map<string, OrchestrationV2TurnItem>();
    for (const [id, item] of unpersistedSettledItems) preserveSettlements.set(id, item);
    if (queuedPersist?.generation === persistGeneration) {
      if (queuedPersist.repair === undefined) {
        for (const [id, item] of queuedPersist.settledItems ?? []) {
          if (!preserveSettlements.has(id)) preserveSettlements.set(id, item);
        }
      } else if (!queuedPersist.repair.saved) {
        for (const [id, item] of queuedPersist.repair.settledItems) {
          if (!preserveSettlements.has(id)) preserveSettlements.set(id, item);
        }
      }
    }
    if (pendingFinalizerSave !== undefined && !pendingFinalizerSave.saved) {
      for (const [id, item] of pendingFinalizerSave.settledItems) {
        if (!preserveSettlements.has(id)) preserveSettlements.set(id, item);
      }
    }
    const priorTerminal = collectTerminalItems(threadId, previous.data.value);
    const candidateSources: ReadonlyArray<ReadonlyMap<string, OrchestrationV2TurnItem>> = [
      priorTerminal,
      preserveSettlements,
      reconciledSettledItems,
    ];
    const matchedCandidates = new Map<string, OrchestrationV2TurnItem>();
    const findMatchingCandidate = (item: OrchestrationV2TurnItem, id: string) => {
      for (const source of candidateSources) {
        const candidate = source.get(id);
        if (candidate !== undefined && canSettleTurnItem(item, candidate)) {
          return candidate;
        }
      }
      return undefined;
    };
    const checkIncoming = (id: string, item: OrchestrationV2TurnItem) => {
      const superseded = supersededByStopExecution.get(id);
      if (superseded !== undefined && isSameTurnItemExecution(item, superseded)) {
        return;
      }
      if (!isOrchestrationV2WorkActive(item.status)) {
        const existingSettled = preserveSettlements.get(id) ?? reconciledSettledItems.get(id);
        if (existingSettled !== undefined && !isSameTurnItemExecution(item, existingSettled)) {
          preserveSettlements.delete(id);
          reconciledSettledItems.delete(id);
          supersededByStopExecution.delete(id);
        }
        return;
      }
      const matched = findMatchingCandidate(item, id);
      if (matched === undefined) {
        preserveSettlements.delete(id);
        reconciledSettledItems.delete(id);
        supersededByStopExecution.delete(id);
      } else {
        supersededByStopExecution.delete(id);
        matchedCandidates.set(id, matched);
        preserveSettlements.set(id, matched);
        reconciledSettledItems.set(id, matched);
      }
    };
    for (const item of incomingProjection.turnItems) checkIncoming(item.id, item);
    for (const row of incomingProjection.visibleTurnItems) {
      if (row.sourceThreadId === threadId) checkIncoming(row.sourceItemId, row.item);
    }
    const projection =
      matchedCandidates.size === 0
        ? incomingProjection
        : settleTurnItems(threadId, incomingProjection, matchedCandidates);
    return { projection, preserveSettlements };
  });
  const invalidatePendingPersistence = (options?: {
    readonly authoritativeReplacement?: boolean;
    readonly preserveSettlements?: ReadonlyMap<string, OrchestrationV2TurnItem>;
    readonly replacementSnapshot?: {
      readonly createdAt: DateTime.Utc;
      readonly snapshotSequence: number;
    };
  }) =>
    Effect.sync(() => {
      syncInheritedSaveState();
      syncInvalidatedWrites();
      persistGeneration += 1;
      if (lastKnownDisk !== undefined) recordInvalidatedDisk(lastKnownDisk);
      for (const snap of uncertainCommittedSnapshots) recordInvalidatedDisk(snap);
      uncertainCommittedSnapshots.clear();
      if (resumeCache !== undefined) {
        const sharedUncertain = sharedUncertainSnapshotsFor(resumeCache);
        for (const snap of sharedUncertain) recordInvalidatedDisk(snap);
        sharedUncertain.clear();
      }
      for (const active of inFlightLocalWrites) {
        if (active.committedSnapshot !== undefined) recordInvalidatedDisk(active.committedSnapshot);
        if (!active.done) invalidatedWrites.add(active);
      }
      for (const active of inheritedSharedWrites) {
        if (active.committedSnapshot !== undefined) recordInvalidatedDisk(active.committedSnapshot);
        if (!active.done) invalidatedWrites.add(active);
      }
      if (resumeCache !== undefined) {
        for (const active of sharedInFlightWritesFor(resumeCache)) {
          if (active.committedSnapshot !== undefined) {
            recordInvalidatedDisk(active.committedSnapshot);
          }
          if (!active.done) invalidatedWrites.add(active);
        }
      }
      for (const save of [
        pendingFinalizerSave,
        inheritedFinalizerSave,
        inheritedRepair,
        queuedPersist?.repair,
      ]) {
        if (save?.committedSnapshot !== undefined) {
          recordInvalidatedDisk(save.committedSnapshot);
        }
      }
      authoritativeReplacement = options?.authoritativeReplacement === true;
      if (
        options?.replacementSnapshot === undefined ||
        !isAtOrBelowForeignFloor(
          foreignRepairFloor,
          options.replacementSnapshot.createdAt,
          options.replacementSnapshot.snapshotSequence,
        )
      ) {
        foreignRepairFloor = undefined;
      }
      pendingFinalizerSave = undefined;
      queuedPersist = undefined;
      repairBaseline = undefined;
      savedSnapshot = undefined;
      unpersistedSettledItems.clear();
      if (options?.preserveSettlements !== undefined) {
        for (const [id, item] of options.preserveSettlements) {
          unpersistedSettledItems.set(id, item);
        }
      }
    }).pipe(
      Effect.andThen(Queue.clear(persistence)),
      Effect.andThen(
        options?.authoritativeReplacement === true
          ? (cache.invalidateThreadWrites?.(environmentId, threadId) ?? Effect.void)
          : Effect.void,
      ),
      Effect.asVoid,
    );
  const queuePersist = (
    snapshot: OrchestrationV2ThreadDetailSnapshot,
    generation = persistGeneration,
    repair?: PendingStopRepair,
  ) =>
    Effect.suspend(() => {
      if (generation !== persistGeneration) return Effect.void;
      const settledItems =
        repair !== undefined
          ? repair.settledItems
          : unpersistedSettledItems.size > 0
            ? new Map(unpersistedSettledItems)
            : undefined;
      const pending: PendingPersist = {
        generation,
        snapshot,
        ...(settledItems === undefined ? {} : { settledItems }),
        ...(repair === undefined ? {} : { repair }),
      };
      queuedPersist = pending;
      repairBaseline = undefined;
      syncRetainedPersistence();
      return Queue.offer(persistence, pending).pipe(Effect.asVoid);
    });

  const persist = Effect.fn("EnvironmentThreadState.persist")(function* (
    snapshot: OrchestrationV2ThreadDetailSnapshot,
    generation = persistGeneration,
    repair?: PendingStopRepair,
    finalizerSave?: PendingFinalizerSave,
    settledItems?: ReadonlyMap<string, OrchestrationV2TurnItem>,
  ) {
    if (generation !== persistGeneration) return;
    if (resumeCache !== undefined && resumeCache.owner !== owner) return;
    if (committed.state.status === "deleted") return;
    if (repair?.saved === true) return;
    const includedSettlements: ReadonlyMap<string, OrchestrationV2TurnItem> = new Map(
      settledItems ?? repair?.settledItems ?? finalizerSave?.settledItems ?? [],
    );
    const predecessor = inheritedInFlight;
    const sharedSave = repair ?? finalizerSave;
    const inFlight = sharedSave === undefined ? undefined : yield* Deferred.make<boolean>();
    if (sharedSave !== undefined && inFlight !== undefined) {
      sharedSave.inFlight = inFlight;
    }
    const finishInFlight =
      inFlight === undefined
        ? Effect.void
        : Effect.suspend(() => {
            if (sharedSave !== undefined && sharedSave.inFlight === inFlight) {
              sharedSave.inFlight = undefined;
            }
            return Deferred.succeed(inFlight, sharedSave?.saved === true).pipe(Effect.asVoid);
          });
    yield* Effect.gen(function* () {
      if (predecessor !== undefined && predecessor !== inFlight) {
        yield* Deferred.await(predecessor);
        if (inheritedInFlight === predecessor) inheritedInFlight = undefined;
        if (generation !== persistGeneration) return;
        if (resumeCache !== undefined && resumeCache.owner !== owner) return;
        if (committed.state.status === "deleted" || repair?.saved === true) return;
        if (
          repair === undefined &&
          finalizerSave === undefined &&
          queuedPersist !== undefined &&
          queuedPersist.generation === generation &&
          queuedPersist.snapshot !== snapshot
        ) {
          return;
        }
      }
      for (const write of Array.from(invalidatedWrites)) {
        if (!write.done) yield* Deferred.await(write.finished);
      }
      if (generation !== persistGeneration) return;
      if (resumeCache !== undefined && resumeCache.owner !== owner) return;
      if (committed.state.status === "deleted" || repair?.saved === true) return;
      if (
        repair === undefined &&
        finalizerSave === undefined &&
        queuedPersist !== undefined &&
        queuedPersist.generation === generation &&
        queuedPersist.snapshot !== snapshot
      ) {
        return;
      }
      syncInheritedSaveState();
      syncInvalidatedWrites();
      if (
        committed.persisted &&
        !authoritativeReplacement &&
        includedSettlements.size === 0 &&
        matchesThreadSnapshot(
          committed,
          snapshot.projection,
          snapshot.snapshotSequence,
          historyMetaFromSnapshot(snapshot),
        )
      ) {
        if (sharedSave !== undefined) sharedSave.saved = true;
        return;
      }
      const resolveCandidateOwnership = () => {
        const belowForeignFloor = isAtOrBelowForeignFloor(
          foreignRepairFloor,
          snapshot.projection.thread.createdAt,
          snapshot.snapshotSequence,
        );
        const candidateOwned = repair?.ownedByClient !== false && !belowForeignFloor;
        const effectiveCandidate =
          belowForeignFloor &&
          foreignRepairFloor !== undefined &&
          DateTime.Equivalence(
            foreignRepairFloor.createdAt,
            snapshot.projection.thread.createdAt,
          ) &&
          snapshot.snapshotSequence < foreignRepairFloor.snapshotSequence
            ? { ...snapshot, snapshotSequence: foreignRepairFloor.snapshotSequence }
            : snapshot;
        return { candidateOwned, effectiveCandidate };
      };
      const initialCandidate = resolveCandidateOwnership();
      let lastCandidateOwned = initialCandidate.candidateOwned;
      let observedDisk: OrchestrationV2ThreadDetailSnapshot | undefined;
      let skippedAsAlreadyCurrent = false;
      let ownsWrittenCursor = false;
      const activeWrite: InFlightCacheWrite = {
        snapshot: initialCandidate.effectiveCandidate,
        done: false,
        finished: yield* Deferred.make<void>(),
      };
      inFlightLocalWrites.add(activeWrite);
      const sharedWrites =
        resumeCache === undefined ? undefined : sharedInFlightWritesFor(resumeCache);
      sharedWrites?.add(activeWrite);
      const writeEffect: Effect.Effect<
        Option.Option<OrchestrationV2ThreadDetailSnapshot>,
        Persistence.ConnectionPersistenceError
      > = cache.updateThread !== undefined
        ? cache.updateThread(environmentId, threadId, (disk) => {
            if (
              generation !== persistGeneration ||
              (resumeCache !== undefined && resumeCache.owner !== owner) ||
              committed.state.status === "deleted" ||
              repair?.saved === true
            ) {
              skippedAsAlreadyCurrent = false;
              ownsWrittenCursor = false;
              return Option.none();
            }
            syncInvalidatedWrites();
            observedDisk = Option.getOrUndefined(disk);
            if (
              observedDisk !== undefined &&
              (DateTime.isGreaterThan(
                observedDisk.projection.thread.createdAt,
                snapshot.projection.thread.createdAt,
              ) ||
                (DateTime.Equivalence(
                  observedDisk.projection.thread.createdAt,
                  snapshot.projection.thread.createdAt,
                ) &&
                  observedDisk.snapshotSequence > snapshot.snapshotSequence)) &&
              !(
                authoritativeReplacement &&
                matchesAnyInvalidatedDisk(observedDisk, snapshot, invalidatedDisks)
              ) &&
              !isOwnedDiskSnapshot(observedDisk)
            ) {
              noteForeignRepairFloor(observedDisk);
            }
            const { candidateOwned, effectiveCandidate } = resolveCandidateOwnership();
            lastCandidateOwned = candidateOwned;
            const plan = mergeThreadSnapshotForDisk(
              threadId,
              disk,
              effectiveCandidate,
              includedSettlements,
              authoritativeReplacement,
              invalidatedDisks,
              candidateOwned,
              repair?.ownedByClient === false,
              currentOwnedDiskBaselines(),
            );
            if (Option.isSome(plan)) {
              activeWrite.snapshot = plan.value.snapshot;
              ownsWrittenCursor = plan.value.ownedByCandidate;
              activeWrite.attemptedSnapshot = plan.value.ownedByCandidate
                ? plan.value.snapshot
                : undefined;
              skippedAsAlreadyCurrent = false;
              return Option.some(plan.value.snapshot);
            }
            ownsWrittenCursor = false;
            activeWrite.attemptedSnapshot = undefined;
            skippedAsAlreadyCurrent = true;
            return Option.none();
          })
        : Effect.gen(function* () {
            const disk = yield* cache
              .loadThread(environmentId, threadId)
              .pipe(Effect.orElseSucceed(() => Option.none<OrchestrationV2ThreadDetailSnapshot>()));
            if (generation !== persistGeneration) return Option.none();
            if (resumeCache !== undefined && resumeCache.owner !== owner) return Option.none();
            if (committed.state.status === "deleted" || repair?.saved === true) {
              return Option.none();
            }
            syncInvalidatedWrites();
            observedDisk = Option.getOrUndefined(disk);
            if (
              observedDisk !== undefined &&
              (DateTime.isGreaterThan(
                observedDisk.projection.thread.createdAt,
                snapshot.projection.thread.createdAt,
              ) ||
                (DateTime.Equivalence(
                  observedDisk.projection.thread.createdAt,
                  snapshot.projection.thread.createdAt,
                ) &&
                  observedDisk.snapshotSequence > snapshot.snapshotSequence)) &&
              !(
                authoritativeReplacement &&
                matchesAnyInvalidatedDisk(observedDisk, snapshot, invalidatedDisks)
              ) &&
              !isOwnedDiskSnapshot(observedDisk)
            ) {
              noteForeignRepairFloor(observedDisk);
            }
            const { candidateOwned, effectiveCandidate } = resolveCandidateOwnership();
            lastCandidateOwned = candidateOwned;
            const plan = mergeThreadSnapshotForDisk(
              threadId,
              disk,
              effectiveCandidate,
              includedSettlements,
              authoritativeReplacement,
              invalidatedDisks,
              candidateOwned,
              repair?.ownedByClient === false,
              currentOwnedDiskBaselines(),
            );
            if (Option.isNone(plan)) {
              ownsWrittenCursor = false;
              skippedAsAlreadyCurrent = true;
              return Option.none();
            }
            activeWrite.snapshot = plan.value.snapshot;
            ownsWrittenCursor = plan.value.ownedByCandidate;
            activeWrite.attemptedSnapshot = plan.value.ownedByCandidate
              ? plan.value.snapshot
              : undefined;
            yield* cache.saveThread(environmentId, plan.value.snapshot);
            return Option.some(plan.value.snapshot);
          });
      yield* writeEffect.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            inFlightLocalWrites.delete(activeWrite);
            sharedWrites?.delete(activeWrite);
            const uncertainOutcome = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause);
            const rawCommittedSnapshot = Exit.isSuccess(exit)
              ? Option.getOrUndefined(exit.value)
              : uncertainOutcome
                ? activeWrite.attemptedSnapshot
                : undefined;
            const ownedCommittedSnapshot =
              rawCommittedSnapshot !== undefined && (!Exit.isSuccess(exit) || ownsWrittenCursor)
                ? rawCommittedSnapshot
                : undefined;
            if (ownedCommittedSnapshot !== undefined) {
              activeWrite.committedSnapshot = ownedCommittedSnapshot;
            }
            activeWrite.done = true;
            yield* Deferred.succeed(activeWrite.finished, undefined);
            if (Exit.isSuccess(exit)) {
              if (
                generation !== persistGeneration &&
                ownedCommittedSnapshot !== undefined &&
                authoritativeReplacement
              ) {
                recordInvalidatedDisk(ownedCommittedSnapshot);
                syncRetainedPersistence();
              }
              const persistedSnapshot =
                rawCommittedSnapshot ?? (skippedAsAlreadyCurrent ? observedDisk : undefined);
              if (persistedSnapshot === undefined && !skippedAsAlreadyCurrent) {
                if (sharedSave !== undefined && sharedSave.inFlight === inFlight) {
                  sharedSave.inFlight = undefined;
                }
                if (inFlight !== undefined) {
                  yield* Deferred.succeed(inFlight, false);
                }
                return;
              }
              if (sharedSave !== undefined) {
                sharedSave.saved = true;
                if (finalizerSave !== undefined) {
                  finalizerSave.ownedByClient = lastCandidateOwned || ownsWrittenCursor;
                }
                if (ownedCommittedSnapshot !== undefined) {
                  sharedSave.committedSnapshot = ownedCommittedSnapshot;
                } else if (
                  lastCandidateOwned &&
                  skippedAsAlreadyCurrent &&
                  observedDisk !== undefined &&
                  observedDisk.snapshotSequence === snapshot.snapshotSequence &&
                  sameFullSnapshot(observedDisk, snapshot)
                ) {
                  sharedSave.committedSnapshot = observedDisk;
                }
                if (persistedSnapshot !== undefined) {
                  sharedSave.persistedSnapshot = persistedSnapshot;
                }
                if (sharedSave.inFlight === inFlight) sharedSave.inFlight = undefined;
              }
              if (inFlight !== undefined) {
                yield* Deferred.succeed(inFlight, true);
              }
              if (generation !== persistGeneration) return;
              if (resumeCache !== undefined && resumeCache.owner !== owner) return;
              if (lastCandidateOwned || ownsWrittenCursor) {
                invalidatedDisks = [];
                invalidatedWrites.clear();
                inheritedSharedWrites.clear();
                uncertainCommittedSnapshots.clear();
                if (resumeCache !== undefined) sharedUncertainSnapshotsFor(resumeCache).clear();
                authoritativeReplacement = false;
              }
              if (ownedCommittedSnapshot !== undefined) {
                lastKnownDisk = ownedCommittedSnapshot;
              } else if (
                lastCandidateOwned &&
                skippedAsAlreadyCurrent &&
                observedDisk !== undefined &&
                observedDisk.snapshotSequence === snapshot.snapshotSequence &&
                sameFullSnapshot(observedDisk, snapshot)
              ) {
                lastKnownDisk = observedDisk;
              }
              removePersistedSettlements(
                includedSettlements,
                persistedSnapshot,
                lastCandidateOwned || ownsWrittenCursor,
              );
              const effectiveSnapshot = persistedSnapshot ?? snapshot;
              const matchesCommitted =
                unpersistedSettledItems.size === 0 &&
                matchesThreadSnapshot(
                  committed,
                  effectiveSnapshot.projection,
                  effectiveSnapshot.snapshotSequence,
                  historyMetaFromSnapshot(effectiveSnapshot),
                );
              const supersededByQueued =
                queuedPersist !== undefined &&
                !matchesCommitted &&
                (repair === undefined
                  ? queuedPersist.snapshot !== snapshot
                  : queuedPersist.repair !== repair);
              if (supersededByQueued) {
                syncRetainedPersistence();
                return;
              }
              savedSnapshot = effectiveSnapshot;
              if (finalizerSave !== undefined && pendingFinalizerSave === finalizerSave) {
                pendingFinalizerSave = undefined;
              }
              if (matchesCommitted) {
                committed = {
                  state: committed.state,
                  sequence: committed.sequence,
                  persisted: true,
                  ...(committed.acceptsBoundedSnapshots === undefined
                    ? {}
                    : { acceptsBoundedSnapshots: committed.acceptsBoundedSnapshots }),
                  ...(lastKnownDisk === undefined ? {} : { lastKnownDisk }),
                  ...(foreignRepairFloor === undefined ? {} : { foreignRepairFloor }),
                };
                if (resumeCache?.owner === owner) resumeCache.snapshot = committed;
                return;
              }
              syncRetainedPersistence();
              return;
            }
            if (ownedCommittedSnapshot !== undefined) {
              if (generation !== persistGeneration && authoritativeReplacement) {
                recordInvalidatedDisk(ownedCommittedSnapshot);
                syncRetainedPersistence();
              } else {
                uncertainCommittedSnapshots.add(ownedCommittedSnapshot);
                if (resumeCache !== undefined) {
                  sharedUncertainSnapshotsFor(resumeCache).add(ownedCommittedSnapshot);
                }
              }
            }
            if (sharedSave !== undefined && sharedSave.inFlight === inFlight) {
              sharedSave.inFlight = undefined;
            }
            if (inFlight !== undefined) {
              yield* Deferred.succeed(inFlight, false);
            }
          }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Could not persist the thread cache.").pipe(
            Effect.annotateLogs({
              environmentId,
              threadId,
              error: error.message,
            }),
          ),
        ),
      );
    }).pipe(Effect.ensuring(finishInFlight));
  });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      syncInheritedSaveState();
      syncInvalidatedWrites();
      const generation = persistGeneration;
      const { state: current, sequence: snapshotSequence } = committed;
      if (Option.isNone(current.data)) return Effect.void;
      const projection = current.data.value;
      if (!current.history.expanded) {
        const finalSnapshot = snapshotToPersist(
          snapshotSequence,
          projection,
          current.history,
          committed.acceptsBoundedSnapshots === true,
        );
        const pendingSettlements = new Map(unpersistedSettledItems);
        if (queuedPersist?.generation === generation) {
          if (queuedPersist.repair === undefined) {
            for (const [id, item] of queuedPersist.settledItems ?? []) {
              if (!pendingSettlements.has(id)) pendingSettlements.set(id, item);
            }
          } else if (!queuedPersist.repair.saved) {
            for (const [id, item] of queuedPersist.repair.settledItems) {
              if (!pendingSettlements.has(id)) pendingSettlements.set(id, item);
            }
          }
        }
        queuedPersist = undefined;
        if (
          committed.persisted &&
          !authoritativeReplacement &&
          pendingSettlements.size === 0 &&
          matchesThreadSnapshot(
            committed,
            finalSnapshot.projection,
            finalSnapshot.snapshotSequence,
            historyMetaFromSnapshot(finalSnapshot),
          )
        ) {
          syncRetainedPersistence();
          return Effect.void;
        }
        const finalizerSave: PendingFinalizerSave = {
          snapshot: finalSnapshot,
          settledItems: pendingSettlements,
          saved: false,
          inFlight: undefined,
        };
        pendingFinalizerSave = finalizerSave;
        repairBaseline = { generation, snapshot: finalSnapshot };
        syncRetainedPersistence();
        return persist(finalSnapshot, generation, undefined, finalizerSave, pendingSettlements);
      }
      // The consumer may still be waiting out its delay; an expanded thread queues
      // only cache repairs, which must survive leaving the thread.
      const pending = queuedPersist;
      if (pending === undefined || pending.generation !== generation) {
        const baseline =
          repairBaseline?.generation === generation
            ? repairBaseline.snapshot
            : pendingFinalizerSave?.snapshot;
        const needsAuthoritativeReset =
          authoritativeReplacement &&
          baseline !== undefined &&
          (invalidatedWrites.size > 0 ||
            invalidatedDisks.some(
              (inv) =>
                inv.snapshotSequence >= baseline.snapshotSequence ||
                !DateTime.Equivalence(
                  inv.projection.thread.createdAt,
                  baseline.projection.thread.createdAt,
                ),
            ));
        if (unpersistedSettledItems.size === 0 && !needsAuthoritativeReset) return Effect.void;
        if (baseline === undefined) return Effect.void;
        if (unpersistedSettledItems.size === 0) {
          const finalizerSave: PendingFinalizerSave = {
            snapshot: baseline,
            settledItems: new Map(),
            saved: false,
            inFlight: undefined,
          };
          pendingFinalizerSave = finalizerSave;
          repairBaseline = { generation, snapshot: baseline };
          syncRetainedPersistence();
          return persist(baseline, generation, undefined, finalizerSave, new Map());
        }
        const settledItems = new Map(unpersistedSettledItems);
        const settledProjection = settleTurnItems(threadId, baseline.projection, settledItems);
        const repairedSnapshot =
          settledProjection === baseline.projection
            ? baseline
            : { ...baseline, projection: settledProjection };
        const repair: PendingStopRepair = {
          snapshot: repairedSnapshot,
          settledItems,
          saved: false,
          inFlight: undefined,
        };
        queuedPersist = { generation, snapshot: repairedSnapshot, settledItems, repair };
        syncRetainedPersistence();
        return persist(repairedSnapshot, generation, repair, undefined, settledItems);
      }
      const repair = pending.repair;
      if (repair === undefined) {
        if (
          pending.snapshot === savedSnapshot &&
          !authoritativeReplacement &&
          unpersistedSettledItems.size === 0
        ) {
          return Effect.void;
        }
        const pendingSettlements = new Map([
          ...unpersistedSettledItems,
          ...(pending.settledItems ?? []),
        ]);
        const finalizerSave: PendingFinalizerSave = {
          snapshot: pending.snapshot,
          settledItems: pendingSettlements,
          saved: false,
          inFlight: undefined,
        };
        pendingFinalizerSave = finalizerSave;
        repairBaseline = { generation: pending.generation, snapshot: pending.snapshot };
        syncRetainedPersistence();
        return persist(
          pending.snapshot,
          pending.generation,
          undefined,
          finalizerSave,
          pendingSettlements,
        );
      }
      if (repair.saved) return Effect.void;
      if (repair.inFlight !== undefined) {
        return Deferred.await(repair.inFlight).pipe(
          Effect.flatMap((succeeded) =>
            succeeded
              ? Effect.void
              : persist(
                  pending.snapshot,
                  pending.generation,
                  repair,
                  undefined,
                  repair.settledItems,
                ),
          ),
        );
      }
      return persist(pending.snapshot, pending.generation, repair, undefined, repair.settledItems);
    }),
  );

  yield* runCachePersistence(
    persistence,
    ({ generation, snapshot, settledItems, repair }) =>
      persist(snapshot, generation, repair, undefined, settledItems),
    {
      isCurrent: ({ generation, repair }) =>
        generation === persistGeneration && repair?.saved !== true,
    },
  ).pipe(Effect.forkScoped);
  if (inheritedRepair !== undefined && queuedPersist !== undefined) {
    const initialRepairPending = queuedPersist;
    if (inheritedRepair.inFlight !== undefined) {
      yield* Deferred.await(inheritedRepair.inFlight).pipe(
        Effect.flatMap((succeeded) => {
          if (inheritedInFlight === inheritedRepair.inFlight) inheritedInFlight = undefined;
          syncInvalidatedWrites();
          if (persistGeneration !== 0) {
            if (authoritativeReplacement) syncRetainedPersistence();
            return Effect.void;
          }
          if (succeeded) {
            syncInheritedSaveState();
            if (queuedPersist === initialRepairPending) {
              queuedPersist = undefined;
              savedSnapshot = inheritedRepair.snapshot;
            }
            syncRetainedPersistence();
            return Effect.void;
          }
          if (queuedPersist !== initialRepairPending) return Effect.void;
          return Queue.offer(persistence, initialRepairPending).pipe(Effect.asVoid);
        }),
        Effect.forkScoped,
      );
    } else if (!inheritedRepair.saved) {
      yield* Queue.offer(persistence, initialRepairPending);
    }
  }
  if (inheritedFinalizerSave?.inFlight !== undefined) {
    const finalizerInFlight = inheritedFinalizerSave.inFlight;
    yield* Deferred.await(finalizerInFlight).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (inheritedInFlight === finalizerInFlight) inheritedInFlight = undefined;
          syncInvalidatedWrites();
          syncInheritedSaveState();
          if (persistGeneration === 0 || authoritativeReplacement) syncRetainedPersistence();
        }),
      ),
      Effect.forkScoped,
    );
  }

  const setConnecting = SubscriptionRef.update(state, (current) =>
    current.status === "deleted" || Option.isSome(current.error)
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        },
  );
  const setReady = SubscriptionRef.update(state, (current) =>
    current.status === "live" || current.status === "deleted" || Option.isSome(current.error)
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        },
  );
  const setDisconnected = Effect.gen(function* () {
    yield* Ref.set(awaitingCompletion, false);
    yield* SubscriptionRef.update(state, (current) => ({
      ...current,
      status: current.status === "deleted" ? current.status : statusWithoutLiveData(current.data),
    }));
  });
  const setStreamError = (message: string) =>
    Ref.set(awaitingCompletion, false).pipe(
      Effect.andThen(
        SubscriptionRef.update(state, (current) => ({
          ...current,
          status:
            current.status === "deleted" ? current.status : statusWithoutLiveData(current.data),
          error: Option.some(message),
        })),
      ),
    );

  const setThread = Effect.fn("EnvironmentThreadState.setThread")(function* (
    thread: OrchestrationV2ThreadProjection,
    options?: {
      readonly resetHistory?: boolean;
      readonly history?: ThreadHistoryMeta;
      readonly clearError?: boolean;
      readonly captureRepairBaseline?: boolean;
    },
  ) {
    const waiting = yield* Ref.get(awaitingCompletion);
    const sequence = yield* SubscriptionRef.get(lastSequence);
    // Atomic with concurrent history meta updates: never get-then-set the whole
    // state when only the projection changes. Bounded installs pass history so
    // projection + cursor persist together in one enqueue.
    const next = yield* SubscriptionRef.updateAndGet(state, (previous) => {
      const history =
        options?.history !== undefined
          ? options.history
          : options?.resetHistory === true
            ? EMPTY_THREAD_HISTORY_META
            : previous.history;
      const error = options?.clearError === true ? Option.none() : previous.error;
      return {
        ...previous,
        data: Option.some(thread),
        status: Option.isSome(error)
          ? ("cached" as const)
          : waiting
            ? ("synchronizing" as const)
            : ("live" as const),
        error,
        history,
        sequence,
      };
    });
    // Active projections can update many times per second and retain large tool
    // payloads. Persist once the run settles so cache encoding stays off the
    // streaming path. Progressive meta rides along when the window is incomplete.
    if (shouldPersistThread(thread, next.history)) {
      const snapshotSequence = yield* SubscriptionRef.get(lastSequence);
      yield* queuePersist(
        snapshotToPersist(
          snapshotSequence,
          thread,
          next.history,
          yield* Ref.get(acceptsBoundedSocketSnapshots),
        ),
      );
    } else if (
      options?.captureRepairBaseline === true &&
      !next.history.expanded &&
      queuedPersist?.generation !== persistGeneration
    ) {
      const snapshotSequence = yield* SubscriptionRef.get(lastSequence);
      repairBaseline = {
        generation: persistGeneration,
        snapshot: snapshotToPersist(
          snapshotSequence,
          thread,
          next.history,
          yield* Ref.get(acceptsBoundedSocketSnapshots),
        ),
      };
    }
  });

  const patchHistoryMeta = (patch: (history: ThreadHistoryMeta) => ThreadHistoryMeta) =>
    SubscriptionRef.update(state, (current) => ({
      ...current,
      history: patch(current.history),
    }));

  // A 404 can arrive before the thread exists, so a miss asks HTTP again while mounted.
  let httpMisses = 0;
  let confirmedDeletionRecovery = false;
  let restoringDeleted = false;
  let parkedDeleted = false;
  let recheckingConfirmedDeletion = false;
  let allowSocketRecheck = initialState.status === "deleted";
  let reloadQueuedForAttempt = false;
  let restorationGeneration = 0;
  let activeRestorationGeneration: number | undefined;
  let dispatchedRestorationGeneration: number | undefined;
  let lastSession: unknown;
  let shellAppearanceVersion = 0;
  let consumedShellAppearanceVersion = 0;
  let unregisterShellAppearance: (() => void) | undefined;
  const shellReappearanceSignals = yield* Queue.sliding<number>(1);
  const setWatchingShellAppearance = (watching: boolean) => {
    const shouldWatch = watching && (resumeCache === undefined || resumeCache.owner === owner);
    if (shouldWatch) {
      if (unregisterShellAppearance !== undefined) return;
      unregisterShellAppearance = onShellThreadAppeared(supervisor, threadId, () => {
        shellAppearanceVersion += 1;
        Queue.offerUnsafe(shellReappearanceSignals, shellAppearanceVersion);
      });
      return;
    }
    const unsubscribe = unregisterShellAppearance;
    unregisterShellAppearance = undefined;
    unsubscribe?.();
  };
  if (initialState.status === "deleted") setWatchingShellAppearance(true);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      parkedDeleted = false;
      setWatchingShellAppearance(false);
    }),
  );
  const beginDeletedRestoration = (): number | undefined => {
    if ((resumeCache !== undefined && resumeCache.owner !== owner) || reloadQueuedForAttempt) {
      return undefined;
    }
    reloadQueuedForAttempt = true;
    httpMisses = 0;
    restoringDeleted = true;
    parkedDeleted = false;
    setWatchingShellAppearance(true);
    consumedShellAppearanceVersion = shellAppearanceVersion;
    recheckingConfirmedDeletion = false;
    allowSocketRecheck = false;
    const generation = ++restorationGeneration;
    activeRestorationGeneration = generation;
    if (resumeCache?.owner === owner) resumeCache.snapshot = undefined;
    return generation;
  };
  const parkOrRetryPendingShellRestore = Effect.fnUntraced(function* () {
    return yield* applyLock.withPermits(1)(
      Effect.gen(function* () {
        if (shellAppearanceVersion > consumedShellAppearanceVersion) {
          reloadQueuedForAttempt = false;
          const retryGeneration = beginDeletedRestoration();
          if (retryGeneration !== undefined) return retryGeneration;
        }
        restoringDeleted = false;
        recheckingConfirmedDeletion = false;
        allowSocketRecheck = false;
        reloadQueuedForAttempt = false;
        activeRestorationGeneration = undefined;
        restorationGeneration += 1;
        yield* Ref.set(awaitingCompletion, false);
        const sequence = yield* SubscriptionRef.get(lastSequence);
        const current = yield* SubscriptionRef.get(state);
        const nextState: EnvironmentThreadState =
          current.status === "deleted" &&
          Option.isNone(current.data) &&
          Option.isNone(current.error) &&
          current.sequence === sequence
            ? current
            : {
                data: Option.none(),
                status: "deleted",
                error: Option.none(),
                history: EMPTY_THREAD_HISTORY_META,
                sequence,
              };
        if (nextState !== current) {
          yield* SubscriptionRef.set(state, nextState);
        }
        committed = {
          state: nextState,
          sequence: nextState.sequence,
          acceptsBoundedSnapshots: yield* Ref.get(acceptsBoundedSocketSnapshots),
          persisted: false,
        };
        if (resumeCache?.owner === owner) {
          resumeCache.snapshot = confirmedDeletionRecovery ? undefined : committed;
        }
        parkedDeleted = true;
        setWatchingShellAppearance(true);
        return undefined;
      }),
    );
  });
  const isConfirmedDeletedFailure = (cause: Cause.Cause<unknown>): boolean =>
    Cause.hasFails(cause) &&
    cause.reasons.some(
      (reason) =>
        reason._tag === "Fail" &&
        isGetThreadProjectionError(reason.error) &&
        reason.error.confirmedDeleted === true &&
        reason.error.threadId === threadId,
    );
  const setDeleted = Effect.fn("EnvironmentThreadState.setDeleted")(function* () {
    confirmedDeletionRecovery = false;
    restoringDeleted = false;
    reloadQueuedForAttempt = false;
    activeRestorationGeneration = undefined;
    restorationGeneration += 1;
    parkedDeleted = false;
    setWatchingShellAppearance(false);
    consumedShellAppearanceVersion = shellAppearanceVersion;
    recheckingConfirmedDeletion = false;
    allowSocketRecheck = false;
    yield* Ref.set(awaitingCompletion, false);
    yield* SubscriptionRef.set(state, {
      data: Option.none(),
      status: "deleted",
      error: Option.none(),
      history: EMPTY_THREAD_HISTORY_META,
      sequence: yield* SubscriptionRef.get(lastSequence),
    });
    deletionGeneration += 1;
    reconciledSettledItems.clear();
    supersededByStopExecution.clear();
    yield* invalidatePendingPersistence();
    yield* remember;
    if (resumeCache !== undefined && resumeCache.owner !== owner) return;
    yield* cache.removeThread(environmentId, threadId).pipe(
      Effect.andThen(
        Effect.sync(() => {
          lastKnownDisk = undefined;
          invalidatedDisks = [];
          invalidatedWrites.clear();
          inheritedSharedWrites.clear();
          uncertainCommittedSnapshots.clear();
          if (resumeCache !== undefined) sharedUncertainSnapshotsFor(resumeCache).clear();
          authoritativeReplacement = false;
        }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the cached thread.").pipe(
          Effect.annotateLogs({
            environmentId,
            threadId,
            error: error.message,
          }),
        ),
      ),
    );
  });

  type EventItem = Extract<OrchestrationV2ThreadStreamItem, { kind: "event" }>;
  type SequencedItem = Extract<
    OrchestrationV2ThreadStreamItem,
    { kind: "event" | "unknown-event" }
  >;
  // Per-batch streaming spans add trace volume without a useful timing boundary.
  const applyEventsLocked = Effect.fnUntraced(function* (
    items: ReadonlyArray<SequencedItem>,
    // Replayed catch-up events may predate a backward host clock correction.
    live: boolean,
  ) {
    const appliedSequence = yield* SubscriptionRef.get(lastSequence);
    let sequence = appliedSequence;
    const fresh: EventItem[] = [];
    for (const item of items) {
      if (item.sequence <= sequence) continue;
      sequence = item.sequence;
      if (item.kind === "event") {
        fresh.push(item);
        continue;
      }
      yield* Effect.logDebug("Skipped a thread event type this client does not know.").pipe(
        Effect.annotateLogs({
          environmentId,
          threadId,
          eventType: item.eventType.slice(0, 64),
          sequence: item.sequence,
        }),
      );
    }
    if (sequence === appliedSequence) return;
    const currentBefore = yield* SubscriptionRef.get(state);
    if (currentBefore.status === "deleted") {
      const deletedAgain = fresh.some(
        (item) => item.event.type === "thread.deleted" && item.event.threadId === threadId,
      );
      if (deletedAgain) {
        const hadPendingRestoration =
          activeRestorationGeneration !== undefined ||
          dispatchedRestorationGeneration !== undefined;
        httpMisses = 0;
        yield* SubscriptionRef.set(lastSequence, sequence);
        yield* setDeleted();
        if (hadPendingRestoration) setWatchingShellAppearance(true);
        return;
      }
      // A reimported thread reuses this id while the subscription is open. Queue one fresh
      // snapshot reload without advancing the cursor past ignored creation/follow-up events.
      const recreated = fresh.some(
        (item) => item.event.type === "thread.created" && item.event.threadId === threadId,
      );
      if (recreated) {
        const generation = beginDeletedRestoration();
        if (generation !== undefined) {
          yield* Queue.offer(resubscribes, { kind: "restoration", generation });
        }
        return;
      }
      if (reloadQueuedForAttempt) return;
    }
    yield* SubscriptionRef.set(lastSequence, sequence);
    if (fresh.length === 0) return;

    if (live) {
      const receivedAtMs = yield* Clock.currentTimeMillis;
      for (const item of fresh) {
        observeServerTime(
          environmentId,
          DateTime.toEpochMillis(item.event.occurredAt),
          receivedAtMs,
        );
      }
    }

    const waiting = yield* Ref.get(awaitingCompletion);
    // Apply against the latest projection/history in one update so a concurrent
    // loadEarlier merge (or history-meta patch) cannot be clobbered by a stale
    // get-then-set rebuild.
    type EventApplyResult =
      | { readonly _tag: "noop" }
      | { readonly _tag: "delete" }
      | {
          readonly _tag: "applied";
          readonly projection: OrchestrationV2ThreadProjection;
          readonly history: ThreadHistoryMeta;
        };

    const applyEvent = (
      current: EnvironmentThreadState,
      item: EventItem,
      touchedTurnItemIds: Set<string>,
    ): readonly [EventApplyResult, EnvironmentThreadState] => {
      if (current.status === "deleted") {
        return [{ _tag: "noop" }, current];
      }
      if (Option.isNone(current.data)) {
        return [
          item.event.type === "thread.deleted" ? { _tag: "delete" } : { _tag: "noop" },
          current,
        ];
      }
      if (item.event.type === "thread.deleted") {
        return [{ _tag: "delete" }, current];
      }

      // Expanded can remain true after the last page. Only unloaded history needs partial updates.
      const partial =
        current.history.hasMoreHistory ||
        current.history.historyCursor !== null ||
        (current.history.gaps?.length ?? 0) > 0
          ? {
              partialTimeline: true as const,
              latestLocalTurnOrdinal: current.history.latestLocalTurnOrdinal,
            }
          : undefined;
      const next = applyOrchestrationV2ProjectionEvent(current.data.value, item.event, partial);
      if (next === null || next === current.data.value) {
        return [{ _tag: "noop" }, current];
      }
      if (item.event.type === "turn-item.updated") {
        touchedTurnItemIds.add(item.event.payload.id);
      }

      let history = current.history;
      if (partial !== undefined && item.event.type === "turn-item.updated") {
        const ordinal = item.event.payload.ordinal;
        const watermark = history.latestLocalTurnOrdinal;
        if (watermark === null || ordinal > watermark) {
          history = { ...history, latestLocalTurnOrdinal: ordinal };
        }
      }

      const updated: EnvironmentThreadState = {
        ...current,
        data: Option.some(next),
        status: waiting ? "synchronizing" : "live",
        error: Option.none(),
        history,
      };
      return [{ _tag: "applied", projection: next, history: updated.history }, updated];
    };

    const reopenedIds: Array<string> = [];
    const settledAheadIds: Array<string> = [];
    const result = yield* SubscriptionRef.modify(
      state,
      (current): readonly [EventApplyResult, EnvironmentThreadState] => {
        const initialData = current.data;
        const touchedTurnItemIds = new Set<string>();
        let result: EventApplyResult = { _tag: "noop" };
        for (const item of fresh) {
          const [applied, next] = applyEvent(current, item, touchedTurnItemIds);
          current = next;
          if (applied._tag !== "noop") result = applied;
          if (applied._tag === "delete") break;
        }
        if (
          result._tag === "applied" &&
          touchedTurnItemIds.size > 0 &&
          Option.isSome(current.data)
        ) {
          const relevantSettlements = new Map<string, OrchestrationV2TurnItem>();
          let preBatchItems: Map<string, OrchestrationV2TurnItem> | undefined;
          let preBatchTerminal: Map<string, OrchestrationV2TurnItem> | undefined;
          for (const id of touchedTurnItemIds) {
            let settled = unpersistedSettledItems.get(id) ?? reconciledSettledItems.get(id);
            if (settled === undefined && !live && Option.isSome(initialData)) {
              preBatchTerminal ??= collectTerminalItems(threadId, initialData.value);
              settled = preBatchTerminal.get(id);
            }
            if (settled !== undefined) relevantSettlements.set(id, settled);
          }
          if (relevantSettlements.size > 0) {
            if (Option.isSome(initialData)) {
              preBatchItems = new Map();
              for (const item of initialData.value.turnItems) preBatchItems.set(item.id, item);
              for (const row of initialData.value.visibleTurnItems) {
                if (row.sourceThreadId === threadId && !preBatchItems.has(row.sourceItemId)) {
                  preBatchItems.set(row.sourceItemId, row.item);
                }
              }
            }
            const projection = current.data.value;
            let changed = false;
            const reconcileItem = (
              item: OrchestrationV2TurnItem,
              id: string,
            ): OrchestrationV2TurnItem => {
              const settled = relevantSettlements.get(id);
              if (settled === undefined) return item;
              const superseded = supersededByStopExecution.get(id);
              if (superseded !== undefined && isSameTurnItemExecution(item, superseded)) {
                return item;
              }
              if (isOrchestrationV2WorkActive(item.status)) {
                if (canSettleTurnItem(item, settled)) {
                  if (superseded !== undefined) settledAheadIds.push(id);
                  return settled;
                }
                reopenedIds.push(id);
                return item;
              }
              const sameExecution = isSameTurnItemExecution(item, settled);
              if (sameExecution) {
                if (superseded !== undefined) settledAheadIds.push(id);
              } else {
                const preBatchItem = preBatchItems?.get(id);
                const leftSettledExecution =
                  preBatchItem !== undefined && isSameTurnItemExecution(preBatchItem, settled);
                if (
                  live ||
                  leftSettledExecution ||
                  isStrictlyNewerTurnItemExecution(item, settled)
                ) {
                  reopenedIds.push(id);
                }
              }
              return item;
            };
            const turnItems = projection.turnItems.map((item) => {
              const reconciled = reconcileItem(item, item.id);
              if (reconciled !== item) changed = true;
              return reconciled;
            });
            const visibleTurnItems = projection.visibleTurnItems.map((row) => {
              if (row.sourceThreadId !== threadId) return row;
              const reconciled = reconcileItem(row.item, row.sourceItemId);
              if (reconciled === row.item) return row;
              changed = true;
              return { ...row, item: reconciled };
            });
            if (changed) {
              const reconciledProjection = { ...projection, turnItems, visibleTurnItems };
              current = { ...current, data: Option.some(reconciledProjection) };
              result = { ...result, projection: reconciledProjection };
            }
          }
        }
        // A batch that changed nothing keeps its state object, so readers do not re-render.
        return [result, result._tag === "noop" ? current : { ...current, sequence }];
      },
    );
    for (const id of settledAheadIds) {
      supersededByStopExecution.delete(id);
    }
    for (const id of reopenedIds) {
      reconciledSettledItems.delete(id);
      unpersistedSettledItems.delete(id);
      supersededByStopExecution.delete(id);
      queuedPersist?.settledItems?.delete(id);
      queuedPersist?.repair?.settledItems.delete(id);
      pendingFinalizerSave?.settledItems.delete(id);
    }

    if (result._tag === "delete") {
      httpMisses = 0;
      yield* setDeleted();
      return;
    }
    if (result._tag === "applied" && shouldPersistThread(result.projection, result.history)) {
      const snapshotSequence = yield* SubscriptionRef.get(lastSequence);
      yield* queuePersist(
        snapshotToPersist(
          snapshotSequence,
          result.projection,
          result.history,
          yield* Ref.get(acceptsBoundedSocketSnapshots),
        ),
      );
    }
  });

  const applyItemLocked = Effect.fn("EnvironmentThreadState.applyItemLocked")(function* (
    item: OrchestrationV2ThreadStreamItem,
  ) {
    if (item.kind === "synchronized") {
      yield* Ref.set(awaitingCompletion, false);
      yield* SubscriptionRef.updateSome(state, (current) =>
        Option.isSome(current.data) &&
        current.status !== "deleted" &&
        current.status !== "live" &&
        Option.isNone(current.error)
          ? Option.some({ ...current, status: "live" as const })
          : Option.none(),
      );
      return;
    }

    if (item.kind === "snapshot") {
      confirmedDeletionRecovery = false;
      restoringDeleted = false;
      reloadQueuedForAttempt = false;
      activeRestorationGeneration = undefined;
      parkedDeleted = false;
      setWatchingShellAppearance(false);
      consumedShellAppearanceVersion = shellAppearanceVersion;
      recheckingConfirmedDeletion = false;
      allowSocketRecheck = false;
      httpMisses = 0;
      yield* Ref.set(forceSnapshot, false);
      const { projection, preserveSettlements } = yield* applyReplacementSettlements(
        boundedSnapshotProjection(item),
        item.snapshotSequence,
      );
      yield* invalidatePendingPersistence({
        authoritativeReplacement: true,
        preserveSettlements,
        replacementSnapshot: {
          createdAt: projection.thread.createdAt,
          snapshotSequence: item.snapshotSequence,
        },
      });
      yield* SubscriptionRef.set(lastSequence, item.snapshotSequence);
      const hasProgressiveHistory =
        item.historyCursor !== undefined ||
        item.hasMoreHistory !== undefined ||
        item.latestLocalTurnOrdinal !== undefined;
      yield* setThread(
        projection,
        hasProgressiveHistory
          ? {
              history: historyMetaFromSnapshot({ ...item, projection }),
              clearError: true,
              captureRepairBaseline: true,
            }
          : { resetHistory: true, clearError: true, captureRepairBaseline: true },
      );
      return;
    }

    yield* applyEventsLocked([item], false);
  });

  // Items held until the completion marker apply together, so a replay-only resume renders once.
  // A new attempt drops the previous attempt's held and late items (unapplied, so its cursor
  // replays them). Both run under applyLock: each batch lands wholly before or after an attempt.
  let attempt: unknown;
  let catchUp: OrchestrationV2ThreadStreamItem[] = [];
  // Keep this per-batch streaming path untraced for the same reason as applyEventsLocked.
  const receiveItems = Effect.fnUntraced(function* (
    received: ReadonlyArray<readonly [input: unknown, item: OrchestrationV2ThreadStreamItem]>,
  ) {
    yield* applyLock.withPermits(1)(
      Effect.gen(function* () {
        let completes = false;
        for (const [input, item] of received) {
          if (input !== attempt) continue;
          catchUp.push(item);
          if (item.kind === "synchronized") completes = true;
        }
        if (catchUp.length === 0) return;
        if (!completes && (yield* Ref.get(awaitingCompletion))) {
          // A warm resume keeps its "live" status until it learns it is behind.
          yield* SubscriptionRef.updateSome(state, (current) =>
            current.status === "live"
              ? Option.some({ ...current, status: "synchronizing" as const })
              : Option.none(),
          );
          return;
        }
        const items = catchUp;
        catchUp = [];
        let live = !(yield* Ref.get(awaitingCompletion));
        let events: SequencedItem[] = [];
        for (const item of items) {
          if (
            item.kind === "unknown-event" ||
            (item.kind === "event" && item.event.type !== "thread.deleted")
          ) {
            events.push(item);
            continue;
          }
          // Clearing the flag first lets the events before the marker publish
          // "live", so a catch-up ending in the marker is one state change.
          if (item.kind === "synchronized") yield* Ref.set(awaitingCompletion, false);
          yield* applyEventsLocked(events, live);
          events = [];
          yield* applyItemLocked(item);
          if (item.kind === "synchronized") live = true;
        }
        yield* applyEventsLocked(events, live);
        yield* remember;
      }),
    );
  });

  const loadEarlier = Effect.fn("EnvironmentThreadState.loadEarlier")(function* (
    throughEntryId?: string,
    workAnchorId?: string,
    range?: ThreadHistoryController.ThreadHistoryRangeRequest,
  ): Effect.fn.Return<ThreadHistoryController.ThreadHistoryLoadEarlierResult> {
    const workCursor = (latest: EnvironmentThreadState) =>
      Option.getOrNull(latest.data)?.visibleTurnItems.find(
        (row) => row.sourceItemId === workAnchorId,
      )?.item.deferredWork?.cursor ?? null;
    const current = yield* SubscriptionRef.get(state);
    const gaps = current.history.gaps ?? [];
    const gapSeamItemId = workAnchorId === undefined ? range?.gapSeamItemId : undefined;
    const detach =
      range?.detach === true && throughEntryId !== undefined && workAnchorId === undefined;
    // Every row the timeline lacks is older than its lowest gap, so a jump asks from there.
    const gap =
      gapSeamItemId === undefined
        ? detach
          ? gaps.at(-1)
          : undefined
        : gaps.find((candidate) => candidate.seamItemId === gapSeamItemId);
    const fromGap = gapSeamItemId !== undefined || gap !== undefined;
    const initialCursor =
      workAnchorId !== undefined
        ? workCursor(current)
        : fromGap
          ? (gap?.cursor ?? null)
          : current.history.historyCursor;
    if (
      current.status === "deleted" ||
      Option.isNone(current.data) ||
      initialCursor === null ||
      (workAnchorId === undefined && !fromGap && !current.history.hasMoreHistory)
    )
      return { _tag: "noop" };
    if (workAnchorId === undefined && current.history.loading) return { _tag: "busy" };
    let requestCursor = initialCursor;
    const isCurrent = (latest: EnvironmentThreadState) =>
      workAnchorId === undefined
        ? holdsHistoryCursor(latest.history, requestCursor)
        : workCursor(latest) === requestCursor;
    const staleResult = (
      latest: EnvironmentThreadState,
    ): ThreadHistoryController.ThreadHistoryLoadEarlierResult =>
      workAnchorId !== undefined && workCursor(latest) !== null
        ? { _tag: "error", message: WORK_HISTORY_CHANGED_ERROR }
        : { _tag: "noop" };
    if (workAnchorId === undefined)
      yield* patchHistoryMeta((history) =>
        holdsHistoryCursor(history, requestCursor)
          ? { ...history, loading: true, error: null }
          : history,
      );
    const failLoad = (message: string) =>
      SubscriptionRef.modify(
        state,
        (
          latest,
        ): readonly [
          ThreadHistoryController.ThreadHistoryLoadEarlierResult,
          EnvironmentThreadState,
        ] =>
          isCurrent(latest)
            ? [
                { _tag: "error", message },
                {
                  ...latest,
                  history:
                    workAnchorId === undefined
                      ? { ...latest.history, loading: false, error: message }
                      : latest.history,
                },
              ]
            : [staleResult(latest), latest],
      );

    // A jump holds its pages back and applies them together, so the timeline lands on the
    // target in one step instead of re-rendering and re-scrolling for each page on the way.
    const jumping = workAnchorId === undefined && throughEntryId !== undefined;
    const reachesTarget = (item: OrchestrationV2TurnItem) =>
      item.id === throughEntryId || ("messageId" in item && item.messageId === throughEntryId);
    const runLoad = Effect.gen(function* () {
      const held: Array<OrchestrationV2ThreadHistoryPage> = [];
      let fetchCursor = requestCursor;
      let continuationBudget = EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET;
      while (true) {
        const preparedOption = yield* SubscriptionRef.get(supervisor.prepared);
        if (Option.isNone(preparedOption) || Option.isNone(httpClient))
          return yield* failLoad("Environment is not connected.");
        const pageResult = yield* fetchEnvironmentThreadHistoryPage({
          prepared: preparedOption.value,
          threadId,
          cursor: fetchCursor,
          throughEntryId: workAnchorId ?? throughEntryId,
          view: workAnchorId === undefined ? undefined : "work",
          detach,
          signer: dpopSigner,
          remoteAuthorization,
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient.value), Effect.result);
        if (Result.isFailure(pageResult))
          return yield* failLoad(formatHistoryError(pageResult.failure));
        const page = pageResult.success;
        const closesGap =
          fromGap &&
          gap !== undefined &&
          page.items.some(
            (row) =>
              row.item.type !== "run_interrupt_request" && row.item.ordinal <= gap.afterOrdinal,
          );
        const nextBudget =
          workAnchorId !== undefined || jumping || closesGap
            ? null
            : nextEarlierHistoryContinuationBudget(page, continuationBudget);
        const keepPaging =
          workAnchorId !== undefined
            ? page.nextCursor !== null
            : page.detached !== true &&
              page.hasMoreHistory &&
              (jumping ? !page.items.some(({ item }) => reachesTarget(item)) : nextBudget !== null);
        if (keepPaging && (page.nextCursor === null || page.nextCursor === fetchCursor))
          return yield* failLoad(
            workAnchorId === undefined
              ? "History did not advance."
              : "Work history did not advance.",
          );
        held.push(page);
        if (jumping && keepPaging && page.nextCursor !== null) {
          fetchCursor = page.nextCursor;
          continue;
        }
        const pages = held.splice(0);
        const waiting = yield* Ref.get(awaitingCompletion);
        const result = yield* applyLock.withPermits(1)(
          Effect.gen(function* () {
            const loaded = yield* SubscriptionRef.modify(
              state,
              (
                latest,
              ): readonly [
                ThreadHistoryController.ThreadHistoryLoadEarlierResult,
                EnvironmentThreadState,
              ] => {
                if (!isCurrent(latest)) return [staleResult(latest), latest];
                if (Option.isNone(latest.data) || latest.status === "deleted")
                  return [{ _tag: "noop" }, { ...latest, history: EMPTY_THREAD_HISTORY_META }];
                let projection = latest.data.value;
                let history = latest.history;
                let pageCursor = requestCursor;
                for (const entry of pages) {
                  const placed = fromGap || entry.detached === true;
                  history =
                    workAnchorId !== undefined
                      ? { ...history, expanded: true }
                      : placed
                        ? {
                            ...applyHistoryRangeMeta(
                              history,
                              projection.visibleTurnItems,
                              entry,
                              pageCursor,
                            ),
                            loading: keepPaging,
                          }
                        : { ...applyHistoryPageMeta(history, entry), loading: keepPaging };
                  projection = mergeOlderSubagentsIntoProjection(
                    mergeOlderHistoryIntoProjection(
                      projection,
                      entry.items,
                      workAnchorId === undefined
                        ? undefined
                        : { anchorId: workAnchorId, nextCursor: entry.nextCursor },
                      placed,
                    ),
                    entry.subagents,
                  );
                  pageCursor = entry.nextCursor ?? pageCursor;
                }
                return [
                  { _tag: "loaded" },
                  {
                    ...latest,
                    data: Option.some(projection),
                    status: workAnchorId === undefined && waiting ? "synchronizing" : latest.status,
                    history,
                  },
                ];
              },
            );
            if (loaded._tag === "loaded") yield* remember;
            return loaded;
          }),
        );
        if (result._tag !== "loaded") return result;
        if (!keepPaging || page.nextCursor === null) return { _tag: "loaded" } as const;
        if (nextBudget !== null) continuationBudget = nextBudget;
        requestCursor = fetchCursor = page.nextCursor;
      }
    });
    return yield* runLoad.pipe(
      Effect.onInterrupt(() =>
        SubscriptionRef.update(state, (latest) => ({
          ...latest,
          history: clearActiveHistoryLoading(requestCursor, latest.history),
        })),
      ),
    );
  });

  // A cached item can stay running after the server finished it, and no event will ever
  // name it again: it can sit outside every bounded window, and a repeated Stop records
  // nothing new. Stop asks the server about each pending item instead of
  // inferring status from what a snapshot omits, and settles only those items.
  const reconcilePendingWork = Effect.fn("EnvironmentThreadState.reconcilePendingWork")(
    function* () {
      const startDeletionGeneration = deletionGeneration;
      const startRollbackGeneration = rollbackGeneration;
      const current = yield* SubscriptionRef.get(state);
      if (current.status === "deleted" || Option.isNone(current.data)) return;
      const startCreatedAt = current.data.value.thread.createdAt;
      const pending = pendingBackgroundTurnItems(current.data.value);
      if (pending.length === 0) return;
      const queriedItems = new Map<string, OrchestrationV2TurnItem>(
        pending.map((item) => [item.id, item]),
      );
      const fetched = yield* Effect.forEach(
        pending,
        (item) =>
          request(ORCHESTRATION_V2_WS_METHODS.getTurnItem, { threadId, itemId: item.id }).pipe(
            Effect.timeout("10 seconds"),
            Effect.map((result) => result.item),
            Effect.orElseSucceed(() => null),
          ),
        { concurrency: 4 },
      );
      const settled = new Map(
        fetched.flatMap((item) =>
          item === null || !isTerminalWorkStatus(item.status) ? [] : [[item.id, item]],
        ),
      );
      yield* applyLock.withPermits(1)(
        Effect.gen(function* () {
          if (
            startDeletionGeneration !== deletionGeneration ||
            startRollbackGeneration !== rollbackGeneration
          )
            return;
          const latest = yield* SubscriptionRef.get(state);
          if (
            latest.status === "deleted" ||
            Option.isNone(latest.data) ||
            !DateTime.Equivalence(latest.data.value.thread.createdAt, startCreatedAt)
          )
            return;
          const thread = settleTurnItems(threadId, latest.data.value, settled);
          const terminalAfterLive = collectTerminalItems(threadId, thread);
          const findLiveItem = (id: string): OrchestrationV2TurnItem | undefined =>
            thread.turnItems.find((candidate) => candidate.id === id) ??
            thread.visibleTurnItems.find(
              (row) => row.sourceThreadId === threadId && row.sourceItemId === id,
            )?.item;
          const isAheadOfQueriedExecution = (
            id: string,
            liveItem: OrchestrationV2TurnItem | undefined,
            reply: OrchestrationV2TurnItem,
          ): boolean => {
            const queriedItem = queriedItems.get(id);
            if (queriedItem === undefined || liveItem === undefined) return false;
            return (
              isSameTurnItemExecution(liveItem, queriedItem) &&
              !canSettleTurnItem(queriedItem, reply)
            );
          };
          let retainedAheadSettlement = false;
          for (const [id, item] of settled) {
            if (terminalAfterLive.get(id) === item) {
              unpersistedSettledItems.set(id, item);
              reconciledSettledItems.set(id, item);
              supersededByStopExecution.delete(id);
            } else if (isAheadOfQueriedExecution(id, findLiveItem(id), item)) {
              unpersistedSettledItems.set(id, item);
              reconciledSettledItems.set(id, item);
              const queriedItem = queriedItems.get(id);
              if (queriedItem !== undefined) supersededByStopExecution.set(id, queriedItem);
              retainedAheadSettlement = true;
            } else {
              const currentTerminal = terminalAfterLive.get(id);
              if (currentTerminal !== undefined) {
                reconciledSettledItems.set(id, currentTerminal);
              }
            }
          }
          if (thread !== latest.data.value) {
            yield* setThread(thread);
            yield* remember;
          } else if (retainedAheadSettlement) {
            syncRetainedPersistence();
          }
          // An expanded timeline is never saved, so reload would bring the stale row back.
          // Repair the snapshot last handed to the cache instead, keeping its window and cursor.
          // A resumed state skipped the cache load, so read the saved snapshot then.
          if (shouldPersistThread(thread, latest.history)) return;
          // A terminal event that landed during the lookup is newer than any reply, and the
          // expanded live state never saves it, whatever the lookup returned.
          const latestItems = new Map<string, OrchestrationV2TurnItem>();
          for (const [id, item] of settled) {
            const liveItem = findLiveItem(id);
            if (
              liveItem === undefined ||
              (isOrchestrationV2WorkActive(liveItem.status)
                ? canSettleTurnItem(liveItem, item) || isAheadOfQueriedExecution(id, liveItem, item)
                : isSameTurnItemExecution(liveItem, item) ||
                  isAheadOfQueriedExecution(id, liveItem, item))
            ) {
              latestItems.set(id, item);
            }
          }
          for (const item of thread.turnItems) {
            if (
              queriedItems.has(item.id) &&
              isTerminalWorkStatus(item.status) &&
              !isAheadOfQueriedExecution(item.id, item, latestItems.get(item.id) ?? item)
            ) {
              latestItems.set(item.id, item);
            }
          }
          if (latestItems.size === 0) return;
          for (const [id, item] of latestItems) {
            unpersistedSettledItems.set(id, item);
            reconciledSettledItems.set(id, item);
          }
          const repairGeneration = persistGeneration;
          const activeRepair =
            queuedPersist?.generation === repairGeneration &&
            queuedPersist.repair !== undefined &&
            !queuedPersist.repair.saved
              ? queuedPersist.repair
              : undefined;
          const itemsToSettle = new Map([
            ...unpersistedSettledItems,
            ...(activeRepair?.settledItems ?? []),
            ...latestItems,
          ]);
          let fallback: OrchestrationV2ThreadDetailSnapshot | undefined;
          let fallbackOwned = true;
          if (activeRepair !== undefined) {
            fallback = activeRepair.snapshot;
            fallbackOwned = activeRepair.ownedByClient !== false;
          } else if (
            queuedPersist?.generation === repairGeneration &&
            queuedPersist.repair === undefined
          ) {
            fallback = queuedPersist.snapshot;
          } else if (repairBaseline?.generation === repairGeneration) {
            fallback = repairBaseline.snapshot;
          }
          const resolved = yield* resolveFreshestRepairBaseline(
            fallback,
            fallbackOwned,
            startCreatedAt,
          );
          if (
            resolved === undefined ||
            !DateTime.Equivalence(resolved.snapshot.projection.thread.createdAt, startCreatedAt) ||
            startDeletionGeneration !== deletionGeneration ||
            startRollbackGeneration !== rollbackGeneration ||
            repairGeneration !== persistGeneration
          )
            return;
          const saved = resolved.snapshot;
          if (!resolved.ownedByClient && noteForeignRepairFloor(saved)) {
            yield* cache.invalidateThreadWrites?.(environmentId, threadId) ?? Effect.void;
          }
          const projection = settleTurnItems(threadId, saved.projection, itemsToSettle);
          if (projection !== saved.projection) {
            const repairedSnapshot = { ...saved, projection };
            yield* queuePersist(repairedSnapshot, repairGeneration, {
              snapshot: repairedSnapshot,
              settledItems: itemsToSettle,
              ownedByClient: resolved.ownedByClient,
              saved: false,
              inFlight: undefined,
            });
          }
        }),
      );
    },
  );

  if (Option.isSome(historyController)) {
    const scope = yield* Scope.Scope;
    const registration = yield* historyController.value.register(environmentId, threadId, {
      loadEarlier: (throughEntryId, workAnchorId, range) =>
        loadEarlier(throughEntryId, workAnchorId, range).pipe(
          Effect.forkIn(scope),
          Effect.flatMap(Fiber.join),
        ),
      reconcilePendingWork: () =>
        reconcilePendingWork().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkIn(scope),
          Effect.flatMap(Fiber.join),
        ),
    });
    yield* Effect.addFinalizer(() => historyController.value.unregister(registration));
  }

  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.runForEach((connectionState) => {
      switch (connectionProjectionPhase(connectionState)) {
        case "synchronizing":
          return setConnecting;
        case "disconnected":
          return setDisconnected;
        case "ready":
          return setReady;
      }
    }),
    Effect.forkScoped,
  );

  const foregroundResubscriptions = Option.match(wakeups, {
    onNone: () => Stream.never,
    onSome: (service) =>
      service.changes.pipe(
        Stream.filterEffect((reason) => {
          const forceResubscribe = ConnectionWakeups.shouldResubscribeAfterWakeup(reason);
          if (!forceResubscribe && !ConnectionWakeups.shouldRecheckDeletedAfterWakeup(reason)) {
            return Effect.succeed(false);
          }
          return applyLock.withPermits(1)(
            Effect.gen(function* () {
              if (!forceResubscribe) {
                const current = yield* SubscriptionRef.get(state);
                if (current.status !== "deleted" || !parkedDeleted) return false;
              }
              parkedDeleted = false;
              consumedShellAppearanceVersion = shellAppearanceVersion;
              dispatchedRestorationGeneration = undefined;
              recheckingConfirmedDeletion = false;
              allowSocketRecheck = true;
              return true;
            }),
          );
        }),
      ),
  });

  const shellReappearances = Stream.fromQueue(shellReappearanceSignals).pipe(
    Stream.filterEffect((version) =>
      applyLock.withPermits(1)(
        Effect.gen(function* () {
          if (version <= consumedShellAppearanceVersion) return false;
          const current = yield* SubscriptionRef.get(state);
          if (current.status !== "deleted" && !confirmedDeletionRecovery && !restoringDeleted) {
            consumedShellAppearanceVersion = version;
            return false;
          }
          if (!parkedDeleted) return false;
          const generation = beginDeletedRestoration();
          if (generation === undefined) return false;
          dispatchedRestorationGeneration = generation;
          return true;
        }),
      ),
    ),
  );

  // Only the first subscription after a warm live resume keeps the retained
  // status. A replacement session or foreground resubscribe on the same scope
  // may have missed events, so those show sync progress until confirmed.
  const resumingLive = yield* Ref.make(initialState.status === "live");
  // A cold open tries the socket snapshot once. Any later cold attempt, after a
  // failure or a dropped session, asks HTTP, which also tells a missing thread
  // apart from a failed load.
  const socketOpenTried = yield* Ref.make(false);
  const socketOnlyOpen = yield* Ref.make(false);
  const failedSocketOnlyOpen = Effect.gen(function* () {
    return (
      (yield* Ref.get(socketOnlyOpen)) && Option.isNone((yield* SubscriptionRef.get(state)).data)
    );
  });
  // A stream defect parks the subscription until something resubscribes it.
  type ResubscribeSignal =
    | { readonly kind: "retry" }
    | { readonly kind: "restoration"; readonly generation: number };
  const resubscribes = yield* Queue.unbounded<ResubscribeSignal>();
  // A resumed replay that dies (an event this client cannot decode) dies the same
  // way from the same cursor, so later attempts reload the full snapshot until one applies.
  const resuming = yield* Ref.make(false);
  // A subagent can settle on the server without an event a replay would carry, so a cached
  // live subagent opens with a snapshot rather than resuming from the saved cursor.
  const forceSnapshot = yield* Ref.make(
    Option.exists(cachedThread, (thread) =>
      thread.subagents.some((subagent) => isOrchestrationV2WorkActive(subagent.status)),
    ),
  );
  const markSynchronizing = Effect.gen(function* () {
    if (yield* Ref.get(resumingLive)) return;
    yield* SubscriptionRef.update(state, (current) =>
      current.status === "deleted"
        ? restoringDeleted && !confirmedDeletionRecovery
          ? { ...current, status: "synchronizing" as const, error: Option.none() }
          : Option.isSome(current.error)
            ? { ...current, error: Option.none() }
            : current
        : { ...current, status: "synchronizing" as const, error: Option.none() },
    );
  });

  yield* markSynchronizing;
  let defectRetries = 0;
  const backOffAfterDefect = Effect.suspend(() => {
    const retryDelay = subscriptionRetryDelay(THREAD_SUBSCRIPTION_RETRY_DELAY, defectRetries);
    defectRetries += 1;
    return setStreamError(THREAD_SYNC_ERROR).pipe(Effect.andThen(Effect.sleep(retryDelay)));
  });
  const followThread = (): Effect.Effect<
    void,
    never,
    EnvironmentSupervisor.EnvironmentSupervisor
  > =>
    subscribeDynamicWithInput(
      ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      Effect.fn("EnvironmentThreadState.makeSubscribeInput")(function* (session) {
        const cancelledRestoration = yield* applyLock.withPermits(1)(
          Effect.sync(() => {
            const sessionChanged = lastSession !== undefined && session !== lastSession;
            const cancelled =
              !sessionChanged &&
              dispatchedRestorationGeneration !== undefined &&
              dispatchedRestorationGeneration !== activeRestorationGeneration;
            dispatchedRestorationGeneration = undefined;
            attempt = undefined;
            catchUp = [];
            reloadQueuedForAttempt = false;
            if (cancelled) {
              if (shellAppearanceVersion > consumedShellAppearanceVersion) {
                const generation = beginDeletedRestoration();
                if (generation !== undefined) {
                  reloadQueuedForAttempt = false;
                  lastSession = session;
                  return false;
                }
              }
              parkedDeleted = true;
              setWatchingShellAppearance(true);
              return true;
            }
            parkedDeleted = false;
            if (sessionChanged) {
              consumedShellAppearanceVersion = shellAppearanceVersion;
              recheckingConfirmedDeletion = false;
              allowSocketRecheck = true;
            }
            lastSession = session;
            return false;
          }),
        );
        if (cancelledRestoration) {
          return yield* Effect.never;
        }
        let current = yield* SubscriptionRef.get(state);
        // Imports can restore a deleted thread under its id. Check once per attempt
        // for an event-confirmed deletion, distinct from a cold open that got a 404.
        const recheckDeletion =
          !restoringDeleted && current.status === "deleted" && httpMisses === 0;
        if (recheckDeletion || restoringDeleted || confirmedDeletionRecovery) {
          setWatchingShellAppearance(true);
          consumedShellAppearanceVersion = shellAppearanceVersion;
        }

        const config = yield* Effect.option(session.initialConfig);
        yield* Ref.set(awaitingCompletion, true);
        yield* markSynchronizing;
        yield* Ref.set(resumingLive, false);

        // A server that pages snapshots sends the same bounded window over the
        // socket, so a cold open can skip the HTTP round trip.
        const socketOnly =
          !recheckDeletion &&
          Option.isNone(current.data) &&
          canLoadHistory &&
          Option.exists(config, (value) => value.threadSnapshotPagination === true) &&
          !(yield* Ref.getAndSet(socketOpenTried, true));
        yield* Ref.set(socketOnlyOpen, socketOnly);

        if (Option.isNone(current.data) && !socketOnly) {
          const prepared = yield* SubscriptionRef.get(supervisor.prepared).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () =>
                  SubscriptionRef.changes(supervisor.prepared).pipe(
                    Stream.filter(Option.isSome),
                    Stream.map((value) => value.value),
                    Stream.runHead,
                    Effect.map(Option.getOrThrow),
                  ),
              }),
            ),
          );
          consumedShellAppearanceVersion = shellAppearanceVersion;
          const httpResult: ThreadSnapshotLoader.ThreadSnapshotLoadResult =
            yield* snapshotLoader.load(prepared, threadId);
          switch (httpResult._tag) {
            case "present": {
              httpMisses = 0;
              recheckingConfirmedDeletion = false;
              allowSocketRecheck = false;
              if (canLoadHistory && httpResult.history !== undefined) {
                yield* Ref.set(acceptsBoundedSocketSnapshots, true);
              }
              // Atomic projection + progressive meta so a settled bounded window
              // never persists as a complete full-timeline cache entry. Socket
              // snapshots still go through applyItem (resetHistory).
              yield* applyLock.withPermits(1)(
                Effect.gen(function* () {
                  confirmedDeletionRecovery = false;
                  restoringDeleted = false;
                  reloadQueuedForAttempt = false;
                  activeRestorationGeneration = undefined;
                  parkedDeleted = false;
                  setWatchingShellAppearance(false);
                  consumedShellAppearanceVersion = shellAppearanceVersion;
                  const { projection, preserveSettlements } = yield* applyReplacementSettlements(
                    httpResult.snapshot.projection,
                    httpResult.snapshot.snapshotSequence,
                  );
                  yield* invalidatePendingPersistence({
                    authoritativeReplacement: true,
                    preserveSettlements,
                    replacementSnapshot: {
                      createdAt: projection.thread.createdAt,
                      snapshotSequence: httpResult.snapshot.snapshotSequence,
                    },
                  });
                  yield* SubscriptionRef.set(lastSequence, httpResult.snapshot.snapshotSequence);
                  const history: ThreadHistoryMeta =
                    httpResult.history !== undefined
                      ? historyMetaFromSnapshot({
                          ...httpResult.snapshot,
                          projection,
                          ...httpResult.history,
                        })
                      : EMPTY_THREAD_HISTORY_META;
                  yield* setThread(projection, {
                    history,
                    clearError: true,
                    captureRepairBaseline: true,
                  });
                  yield* remember;
                }),
              );
              current = yield* SubscriptionRef.get(state);
              break;
            }
            case "missing": {
              if (recheckDeletion || restoringDeleted || confirmedDeletionRecovery) {
                const retryGeneration = yield* parkOrRetryPendingShellRestore();
                if (retryGeneration !== undefined) {
                  yield* Queue.offer(resubscribes, {
                    kind: "restoration",
                    generation: retryGeneration,
                  });
                }
                return yield* Effect.never;
              }
              if ((yield* SubscriptionRef.get(state)).status !== "deleted") yield* setDeleted();
              // A 404 also means "not created yet". Only a delete event may outlive this mount.
              if (resumeCache?.owner === owner) resumeCache.snapshot = undefined;
              yield* Effect.sleep(
                subscriptionRetryDelay(THREAD_SUBSCRIPTION_RETRY_DELAY, httpMisses++),
              );
              yield* Queue.offer(resubscribes, { kind: "retry" });
              return yield* Effect.never;
            }
            case "unavailable": {
              if (recheckDeletion) {
                if (!allowSocketRecheck) {
                  const retryGeneration = yield* parkOrRetryPendingShellRestore();
                  if (retryGeneration !== undefined) {
                    yield* Queue.offer(resubscribes, {
                      kind: "restoration",
                      generation: retryGeneration,
                    });
                  }
                  return yield* Effect.never;
                }
                allowSocketRecheck = false;
                recheckingConfirmedDeletion = true;
              }
              break;
            }
          }
        }

        const sequence = yield* SubscriptionRef.get(lastSequence);
        const canResume = Option.isSome(current.data) && !(yield* Ref.get(forceSnapshot));
        yield* Ref.set(resuming, canResume);
        const acceptBoundedSnapshot = yield* Ref.get(acceptsBoundedSocketSnapshots);

        const input = {
          threadId,
          ...(canResume ? { afterSequence: sequence } : {}),
          requestCompletionMarker: true as const,
          ...(acceptBoundedSnapshot
            ? {
                acceptBoundedSnapshot: true as const,
                acceptDeferredWork: true as const,
                acceptCompactTurnItems: true as const,
                acceptCompactIds: true as const,
              }
            : {}),
          acceptDedupedBodies: true as const,
        };
        attempt = input;
        return input;
      }),
      {
        // A socket-only open that fails retries over HTTP, which tells a
        // missing thread apart from a failure, before showing an error.
        onDefect: Effect.fn("EnvironmentThreadState.onDefect")(function* (cause) {
          if (yield* failedSocketOnlyOpen) {
            yield* Ref.set(socketOnlyOpen, false);
            return yield* Queue.offer(resubscribes, { kind: "retry" });
          }
          if (!Cause.hasDies(cause)) {
            return yield* setStreamError(THREAD_SYNC_ERROR);
          }
          yield* Ref.set(forceSnapshot, true);
          if (yield* Ref.getAndSet(resuming, false)) {
            return yield* Queue.offer(resubscribes, { kind: "retry" });
          }
          yield* backOffAfterDefect;
          yield* Queue.offer(resubscribes, { kind: "retry" });
        }),
        onExpectedFailure: Effect.fn("EnvironmentThreadState.onExpectedFailure")(function* (cause) {
          if (isConfirmedDeletedFailure(cause)) {
            const failedAttempt = attempt;
            yield* applyLock.withPermits(1)(
              Effect.gen(function* () {
                if (
                  failedAttempt === undefined ||
                  attempt !== failedAttempt ||
                  (resumeCache !== undefined && resumeCache.owner !== owner)
                ) {
                  return;
                }
                yield* Ref.set(awaitingCompletion, false);
                const nextState: EnvironmentThreadState = {
                  data: Option.none(),
                  status: "deleted",
                  error: Option.none(),
                  history: EMPTY_THREAD_HISTORY_META,
                  sequence: yield* SubscriptionRef.get(lastSequence),
                };
                confirmedDeletionRecovery = true;
                restoringDeleted = false;
                reloadQueuedForAttempt = false;
                activeRestorationGeneration = undefined;
                yield* SubscriptionRef.set(state, nextState);
                committed = {
                  state: nextState,
                  sequence: nextState.sequence,
                  acceptsBoundedSnapshots: yield* Ref.get(acceptsBoundedSocketSnapshots),
                  persisted: false,
                };
                if (resumeCache?.owner === owner) resumeCache.snapshot = undefined;
                deletionGeneration += 1;
                reconciledSettledItems.clear();
                supersededByStopExecution.clear();
                yield* invalidatePendingPersistence();
                // Keep shared disk state and skip the empty request announcement so a concurrent
                // restore and any unsent question answer in another tab stay intact.
                yield* cache.invalidateThreadWrites?.(environmentId, threadId) ?? Effect.void;
                if (!recheckingConfirmedDeletion) {
                  recheckingConfirmedDeletion = true;
                  allowSocketRecheck = true;
                  parkedDeleted = false;
                  setWatchingShellAppearance(true);
                  consumedShellAppearanceVersion = shellAppearanceVersion;
                  httpMisses = 0;
                  yield* Queue.offer(resubscribes, { kind: "retry" });
                } else if (shellAppearanceVersion > consumedShellAppearanceVersion) {
                  const retryGeneration = beginDeletedRestoration();
                  if (retryGeneration !== undefined) {
                    yield* Queue.offer(resubscribes, {
                      kind: "restoration",
                      generation: retryGeneration,
                    });
                  }
                } else {
                  recheckingConfirmedDeletion = false;
                  allowSocketRecheck = false;
                  parkedDeleted = true;
                  setWatchingShellAppearance(true);
                }
              }),
            );
            return yield* Effect.never;
          }
          const retryOverHttp = !isAuthorizationFailure(cause) && (yield* failedSocketOnlyOpen);
          if (!retryOverHttp) yield* setStreamError(formatThreadError(cause));
        }),
        retryExpectedFailureAfter: THREAD_SUBSCRIPTION_RETRY_DELAY,
        resubscribe: Stream.mergeAll(
          [
            foregroundResubscriptions.pipe(Stream.as(undefined)),
            shellReappearances.pipe(Stream.as(undefined)),
            Stream.fromQueue(resubscribes).pipe(
              Stream.filterEffect((signal) =>
                applyLock.withPermits(1)(
                  Effect.sync(() => {
                    if (signal.kind !== "restoration") {
                      dispatchedRestorationGeneration = undefined;
                      return true;
                    }
                    if (signal.generation !== activeRestorationGeneration) {
                      return false;
                    }
                    dispatchedRestorationGeneration = signal.generation;
                    return true;
                  }),
                ),
              ),
              Stream.as(undefined),
            ),
          ],
          { concurrency: "unbounded" },
        ),
      },
    ).pipe(
      Stream.runForEachArray((items) =>
        receiveItems(items).pipe(
          Effect.andThen(
            Effect.sync(() => {
              defectRetries = 0;
            }),
          ),
        ),
      ),
      // A defect while applying items ends the stream; resubscribe for a fresh snapshot.
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread subscription failed; resubscribing.", {
              cause: Cause.pretty(cause),
              environmentId,
              threadId,
            }).pipe(
              Effect.andThen(Ref.set(forceSnapshot, true)),
              Effect.andThen(backOffAfterDefect),
              Effect.andThen(Effect.suspend(followThread)),
            ),
      ),
    );
  yield* Effect.forkScoped(followThread());

  return state;
});

// Following stops at removal but leaves the last value, so an open screen would keep the thread.
const environmentRemovals = (environmentId: EnvironmentIdType) =>
  Stream.unwrap(
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.map((registry) =>
        SubscriptionRef.changes(registry.entries).pipe(
          Stream.map((entries) => entries.has(environmentId)),
          Stream.changes,
          Stream.dropWhile((registered) => !registered),
          Stream.filter((registered) => !registered),
        ),
      ),
    ),
  );

function threadStateChanges(
  environmentId: EnvironmentIdType,
  threadId: ThreadIdType,
  resumeCache?: ThreadResumeCache,
) {
  return Stream.merge(
    followStreamInEnvironment(
      environmentId,
      Stream.unwrap(
        makeEnvironmentThreadState(threadId, resumeCache).pipe(Effect.map(SubscriptionRef.changes)),
      ),
    ),
    environmentRemovals(environmentId).pipe(Stream.as(EMPTY_ENVIRONMENT_THREAD_STATE)),
  );
}

export function createEnvironmentThreadStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    | EnvironmentRegistry.EnvironmentRegistry
    | Persistence.EnvironmentCacheStore
    | ThreadSnapshotLoader.ThreadSnapshotLoader
    | R,
    E
  >,
) {
  // Cache definitions must outlive collectible live-atom definitions. The
  // registry retains these nodes without retaining environment or RPC scopes.
  const resumeFamily = Atom.family((key: string) =>
    Atom.make((): ThreadResumeCache => ({
      snapshot: undefined,
      owner: undefined,
    })).pipe(
      Atom.setIdleTTL(THREAD_SNAPSHOT_IDLE_TTL_MS),
      Atom.withLabel(`environment-thread-resume:${key}`),
    ),
  );
  const family = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    const resumeAtom = resumeFamily(key);
    return runtime
      .atom(
        (get) => {
          get.mount(resumeAtom);
          const resume = get.once(resumeAtom);
          const live = threadStateChanges(environmentId, threadId, resume);
          return resume.snapshot === undefined
            ? live
            : Stream.concat(Stream.succeed(cachedThreadState(resume.snapshot.state)), live);
        },
        {
          initialValue: EMPTY_ENVIRONMENT_THREAD_STATE,
        },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state:${key}`));
  });

  return {
    stateAtom: (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
      family(threadKey({ environmentId, threadId })),
  };
}

export * from "./archivedThreads.ts";
export * from "./checkpointDiff.ts";
export * as BoundedThreadSnapshotLoader from "./boundedThreadSnapshotHttp.ts";
export * as ThreadHistoryController from "./threadHistoryController.ts";
export type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
export * from "./threadHistoryMerge.ts";
export * from "./threadSnapshotHttp.ts";
export * from "./composerPathSearch.ts";
export * from "./threadCommands.ts";
export * from "./threadFeedback.ts";
export * from "./threadDetail.ts";
export * from "./threadFamilies.ts";
export * from "./olderSettledThreads.ts";
export * from "./threadShell.ts";
export * from "./threadState.ts";
export * from "./threadTagFilter.ts";

import {
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerSettings,
  type SmartCleanupInspectResult,
  type SmartCleanupOutcome,
  type SmartCleanupReport,
  type SmartCleanupRow,
  smartCleanupOutcome,
  smartCleanupRevision,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { arrayElementsEqual, threadKey } from "./entities.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** A pull request that has not merged can still change, so its facts are read again after this. */
const PULL_REQUEST_MAX_AGE_MS = 5 * 60_000;

/** What one inspect returned, and the report it was started against. */
interface InspectedThread extends ScopedThreadRef {
  readonly generatedAtMs: number;
  readonly result: SmartCleanupInspectResult;
}

/** Rows whose live thread moved on, and how many active threads the rows do not cover. */
export interface SmartCleanupLiveDelta {
  readonly changed: ReadonlyArray<ThreadId>;
  readonly arrivals: number;
}

export interface SmartCleanupEnvironmentInput extends SmartCleanupLiveDelta {
  readonly environmentId: EnvironmentId;
  readonly status: SmartCleanupEnvironmentState["status"];
  readonly rows: ReadonlyMap<ThreadId, SmartCleanupRow>;
}

export interface SmartCleanupEntry extends ScopedThreadRef {
  readonly key: string;
  readonly row: SmartCleanupRow;
  /** Where the row is listed: its outcome, or `changed` once its live thread moved on. */
  readonly bucket: SmartCleanupOutcome | "changed";
  /** For a subagent, side chat or workflow step whose parent is in the report. */
  readonly parentTitle: string | null;
}

export interface SmartCleanupEnvironmentState {
  readonly environmentId: EnvironmentId;
  /** `off`: connected, but its Labs switch is off or its server is too old to have the report. */
  readonly status: "scanning" | "scanned" | "failed" | "offline" | "off";
  readonly threadCount: number;
}

export interface SmartCleanupView {
  readonly environments: ReadonlyArray<SmartCleanupEnvironmentState>;
  /** Every row once, newest request first. A nested thread is listed by its own outcome. */
  readonly entries: ReadonlyArray<SmartCleanupEntry>;
  readonly counts: Readonly<Record<SmartCleanupEntry["bucket"], number>>;
  readonly total: number;
  /** Changed rows plus threads that became active after the report: what a new scan would fix. */
  readonly outdated: number;
  /** False unless every environment was scanned: the threads of the others are unknown. */
  readonly complete: boolean;
}

/** The buckets in display order: decisions first, waits last. */
export const SMART_CLEANUP_BUCKETS = [
  "ready",
  "needs_you",
  "gap",
  "changed",
  "waiting",
] as const satisfies ReadonlyArray<SmartCleanupEntry["bucket"]>;

const NO_ROWS: ReadonlyMap<ThreadId, SmartCleanupRow> = new Map();
const NO_DELTA: SmartCleanupLiveDelta = { changed: [], arrivals: 0 };

const isActive = (thread: OrchestrationV2ThreadShell) =>
  thread.deletedAt === null &&
  thread.archivedAt === null &&
  thread.settledAt === null &&
  thread.settledOverride !== "settled";

// The live list is rebuilt on every streaming tick, but an unchanged thread keeps its object.
const liveRevisions = new WeakMap<OrchestrationV2ThreadShell, string>();
const liveRevision = (thread: OrchestrationV2ThreadShell) => {
  const known = liveRevisions.get(thread);
  if (known !== undefined) return known;
  const revision = smartCleanupRevision(thread);
  liveRevisions.set(thread, revision);
  return revision;
};

/** A report's rows, with each later inspect replacing or removing its row. */
export function mergeSmartCleanupRows(
  report: SmartCleanupReport,
  inspected: Iterable<readonly [ThreadId, SmartCleanupInspectResult]>,
): ReadonlyMap<ThreadId, SmartCleanupRow> {
  const rows = new Map(report.rows.map((row) => [row.threadId, row] as const));
  for (const [threadId, result] of inspected) {
    if (result.row === null) rows.delete(threadId);
    else rows.set(threadId, result.row);
  }
  return rows;
}

/**
 * Compares rows with the live thread list. A row is `changed` when the facts it was assessed
 * from differ from the live thread's, or when a listed thread left the list (archived or
 * deleted). The list omits idle nested threads, so a nested row that is absent proves nothing.
 * `liveThreads` is null until the list has loaded.
 */
export function smartCleanupLiveDelta(
  rows: ReadonlyMap<ThreadId, SmartCleanupRow>,
  liveThreads: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | null,
): SmartCleanupLiveDelta {
  if (liveThreads === null) return NO_DELTA;
  const changed: Array<ThreadId> = [];
  let arrivals = 0;
  for (const [threadId, live] of liveThreads) {
    const row = rows.get(threadId);
    if (row === undefined) {
      if (isActive(live)) arrivals += 1;
    } else if (liveRevision(live) !== row.revision) {
      changed.push(threadId);
    }
  }
  for (const row of rows.values()) {
    if (row.parentThreadId === null && !liveThreads.has(row.threadId)) changed.push(row.threadId);
  }
  return { changed, arrivals };
}

/**
 * Lists every environment's rows once. A changed row loses its outcome until the next scan, so
 * a stale Ready is never shown.
 */
export function buildSmartCleanupView(
  environments: ReadonlyArray<SmartCleanupEnvironmentInput>,
): SmartCleanupView {
  const counts = { ready: 0, needs_you: 0, gap: 0, changed: 0, waiting: 0 };
  const entries: Array<SmartCleanupEntry> = [];
  let outdated = 0;
  for (const { environmentId, rows, changed, arrivals } of environments) {
    const changedIds = new Set(changed);
    outdated += changed.length + arrivals;
    for (const row of rows.values()) {
      const bucket = changedIds.has(row.threadId) ? "changed" : smartCleanupOutcome(row.reason);
      counts[bucket] += 1;
      const ref = { environmentId, threadId: row.threadId };
      entries.push({
        ...ref,
        key: threadKey(ref),
        row,
        bucket,
        parentTitle:
          row.parentThreadId === null ? null : (rows.get(row.parentThreadId)?.title ?? null),
      });
    }
  }
  const requestMs = (entry: SmartCleanupEntry) =>
    entry.row.requestAt === null ? 0 : DateTime.toEpochMillis(entry.row.requestAt);
  entries.sort(
    (left, right) => requestMs(right) - requestMs(left) || left.key.localeCompare(right.key),
  );
  return {
    environments: environments.map(({ environmentId, status, rows }) => ({
      environmentId,
      status,
      threadCount: rows.size,
    })),
    entries,
    counts,
    total: entries.length,
    outdated,
    complete: environments.every((environment) => environment.status === "scanned"),
  };
}

/** Whether an inspect should read the row's pull requests from their host again. */
export function smartCleanupNeedsPullRequestRefresh(row: SmartCleanupRow, nowMs: number): boolean {
  return row.pullRequests.some((pullRequest) => {
    if (pullRequest.state === "merged") return false;
    const observedAtMs = Date.parse(pullRequest.observedAt ?? "");
    return Number.isNaN(observedAtMs) || nowMs - observedAtMs > PULL_REQUEST_MAX_AGE_MS;
  });
}

export function createSmartCleanupAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly environmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
    readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
    readonly serverConfigsAtom: Atom.Atom<
      ReadonlyMap<EnvironmentId, { readonly settings: Pick<ServerSettings, "smartCleanupEnabled"> }>
    >;
    readonly liveThreadsAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>;
    /** False until the environment's thread list has arrived, when an empty list means nothing. */
    readonly liveThreadsLoadedAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  },
) {
  // Never cached or persisted: closing the report drops it, and opening it reads again.
  const report = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:smart-cleanup:report",
    tag: WS_METHODS.smartCleanupGetReport,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const reportAtom = (environmentId: EnvironmentId) => report({ environmentId, input: {} });
  const generatedAtMs = (result: AsyncResult.AsyncResult<SmartCleanupReport, unknown>) => {
    const value = AsyncResult.getOrElse(result, () => null);
    return value === null ? null : DateTime.toEpochMillis(value.generatedAt);
  };

  const inspectedAtom = Atom.make<ReadonlyMap<string, InspectedThread>>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel("smart-cleanup:inspected"),
  );
  const latestInspect = new Map<string, number>();
  const inspect = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:smart-cleanup:inspect",
    tag: WS_METHODS.smartCleanupInspect,
    // Stamped when it starts: an answer that outlives its report says nothing about the next one,
    // and a slow answer must not replace the one a later inspect of the same thread already gave.
    onStart: ({ environmentId, input }, registry) => {
      const key = threadKey({ environmentId, threadId: input.threadId });
      const turn = (latestInspect.get(key) ?? 0) + 1;
      latestInspect.set(key, turn);
      return { stamp: generatedAtMs(registry.get(reportAtom(environmentId))), turn };
    },
    onSuccess: ({ environmentId, input }, registry, result, started) =>
      Effect.sync(() => {
        const ref = { environmentId, threadId: input.threadId };
        const stamp = started?.stamp ?? null;
        if (
          stamp === null ||
          stamp !== generatedAtMs(registry.get(reportAtom(environmentId))) ||
          started?.turn !== latestInspect.get(threadKey(ref))
        ) {
          return;
        }
        registry.set(
          inspectedAtom,
          new Map(registry.get(inspectedAtom)).set(threadKey(ref), {
            ...ref,
            generatedAtMs: stamp,
            result,
          }),
        );
      }),
  });

  /** What the last inspect of a thread returned, while its report is the one shown. */
  const inspectedThreadAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const entry = get(inspectedAtom).get(key);
      return entry !== undefined &&
        entry.generatedAtMs === generatedAtMs(get(reportAtom(entry.environmentId)))
        ? entry.result
        : null;
    }),
  );

  /** Null until the environment's report arrives. */
  const rowsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const result = get(reportAtom(environmentId));
      const current = AsyncResult.getOrElse(result, () => null);
      if (current === null) return null;
      const stamp = DateTime.toEpochMillis(current.generatedAt);
      // An inspect made against an earlier report says nothing about this one.
      const own = Array.from(get(inspectedAtom).values())
        .filter((entry) => entry.environmentId === environmentId && entry.generatedAtMs === stamp)
        .map((entry) => [entry.threadId, entry.result] as const);
      return mergeSmartCleanupRows(current, own);
    }),
  );

  // The live list changes on every streaming tick; the delta only when a row's standing does.
  const liveDeltaAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous = NO_DELTA;
    return Atom.make((get) => {
      const rows = get(rowsAtom(environmentId));
      const next =
        rows === null
          ? NO_DELTA
          : smartCleanupLiveDelta(
              rows,
              get(options.liveThreadsLoadedAtom(environmentId))
                ? get(options.liveThreadsAtom(environmentId))
                : null,
            );
      if (
        !arrayElementsEqual(previous.changed, next.changed) ||
        previous.arrivals !== next.arrivals
      ) {
        previous = next;
      }
      return previous;
    });
  });

  /** Connected environments with Smart cleanup on in Labs: the ones a report reads. */
  const scannedEnvironmentIdsAtom = Atom.make((get) => {
    const configs = get(options.serverConfigsAtom);
    const next = get(options.connectedEnvironmentIdsAtom).filter(
      (environmentId) => configs.get(environmentId)?.settings.smartCleanupEnabled === true,
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null && arrayElementsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("smart-cleanup:scanned-environments"));

  const viewAtom = Atom.make((get): SmartCleanupView => {
    const connected = new Set(get(options.connectedEnvironmentIdsAtom));
    const scanned = new Set(get(scannedEnvironmentIdsAtom));
    return buildSmartCleanupView(
      get(options.environmentIdsAtom).map((environmentId): SmartCleanupEnvironmentInput => {
        if (!scanned.has(environmentId)) {
          return {
            environmentId,
            status: connected.has(environmentId) ? "off" : "offline",
            rows: NO_ROWS,
            ...NO_DELTA,
          };
        }
        const result = get(reportAtom(environmentId));
        if (result._tag !== "Success") {
          return {
            environmentId,
            status: result._tag === "Failure" && !result.waiting ? "failed" : "scanning",
            rows: NO_ROWS,
            ...NO_DELTA,
          };
        }
        return {
          environmentId,
          status: "scanned",
          rows: get(rowsAtom(environmentId)) ?? NO_ROWS,
          ...get(liveDeltaAtom(environmentId)),
        };
      }),
    );
  }).pipe(Atom.withLabel("smart-cleanup:view"));

  return { reportAtom, inspect, inspectedThreadAtom, scannedEnvironmentIdsAtom, viewAtom };
}

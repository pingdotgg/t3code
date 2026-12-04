import {
  type EnvironmentId,
  isListedThreadLineage,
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

import { toServerClock } from "../clock.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { arrayElementsEqual, threadKey } from "./entities.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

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
  /** A new scan is under way while the last report's rows stay listed. */
  readonly refreshing?: boolean;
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
  /** A first scan or a rescan is under way somewhere. */
  readonly scanning: boolean;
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
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;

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

/**
 * When a row's snooze ends. No thread event marks that moment, so the digest stays the same
 * while the row stops being true: a question the snooze held back now needs the user.
 */
const snoozeEndOf = (row: SmartCleanupRow) =>
  row.snoozeEndsAt === undefined ? null : DateTime.toEpochMillis(row.snoozeEndsAt);

/** One row's checks ("Why?", "Check again"): the ones under way, and if the newest failed. */
export interface SmartCleanupCheckState {
  /** The turns under way. A check counts only while its own turn is here. */
  readonly pending: ReadonlyArray<number>;
  readonly failed: boolean;
  /** The newest check started. An older one that ends late does not decide `failed`. */
  readonly turn: number;
}

/**
 * Check states by row key. A screen keeps them above its sections, because a check can move a
 * row to another section, which mounts the row again.
 */
export type SmartCleanupCheckStates = ReadonlyMap<string, SmartCleanupCheckState>;

export const startSmartCleanupCheck = (
  states: SmartCleanupCheckStates,
  key: string,
  turn: number,
): SmartCleanupCheckStates =>
  new Map(states).set(key, {
    pending: [...(states.get(key)?.pending ?? []), turn],
    failed: states.get(key)?.failed ?? false,
    turn,
  });

export const finishSmartCleanupCheck = (
  states: SmartCleanupCheckStates,
  key: string,
  turn: number,
  failed: boolean,
): SmartCleanupCheckStates => {
  const state = states.get(key);
  // A scan in between dropped the states, and the row can have a newer check by now. A check
  // from before the scan was for the report it replaced: it ends no check that is listed.
  if (state === undefined || !state.pending.includes(turn)) return states;
  return new Map(states).set(key, {
    ...state,
    pending: state.pending.filter((pending) => pending !== turn),
    failed: turn === state.turn ? failed : state.failed,
  });
};

/**
 * The address to open for a linked pull request, or null. A link is stored as it was given, so
 * only a web address is opened: any other scheme could start another application.
 */
export const smartCleanupPullRequestHref = (url: string): string | null =>
  /^https?:\/\//i.test(url) ? url : null;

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

/** A thread in the loaded list is shown or hidden by the tag filter. Others are absent. */
export type SmartCleanupThreadStanding = "shown" | "hidden" | "absent";

/**
 * Rows to list while a tag filter is on: those whose thread is loaded and shown. The list omits
 * idle subagents, so an absent nested row follows the thread it is nested under. An absent listed
 * thread (archived on another device) can be a hidden one, so it is left out.
 */
export function visibleSmartCleanupRows(
  rows: ReadonlyMap<ThreadId, SmartCleanupRow>,
  standingOf: (threadId: ThreadId) => SmartCleanupThreadStanding,
): ReadonlyMap<ThreadId, SmartCleanupRow> {
  // The step count ends a malformed parent cycle.
  const shown = (row: SmartCleanupRow, steps: number): boolean => {
    const own = standingOf(row.threadId);
    if (own !== "absent") return own === "shown";
    if (row.parentThreadId === null || steps > rows.size) return false;
    const above = standingOf(row.parentThreadId);
    if (above !== "absent") return above === "shown";
    const parent = rows.get(row.parentThreadId);
    return parent !== undefined && shown(parent, steps + 1);
  };
  return new Map([...rows].filter(([, row]) => shown(row, 0)));
}

/**
 * Keys of the threads with a thread under them that is not known to be done: a nested thread, or
 * a task on this or another environment. A thread is done only when a current report has a row
 * for it with no reason of its own (`follows_parent`) and it has not changed since. The report
 * sees what the thread list does not (a held message), so anything less counts as not done.
 */
export function heldThreadKeys(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly threads: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
    /** The rows listed for the environment, or null when it has none to list. */
    readonly rows: ReadonlyMap<ThreadId, SmartCleanupRow> | null;
    /** False while the rows are from before a rescan, or from before the thread list reloaded. */
    readonly current: boolean;
  }>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  // Each thread with the thread it is under. The list omits idle subagents, so rows name
  // parents too.
  const above = new Map<string, string>();
  for (const { environmentId, threads, rows, current } of environments) {
    for (const row of rows?.values() ?? []) {
      if (row.parentThreadId === null) continue;
      const parentKey = threadKey({ environmentId, threadId: row.parentThreadId });
      above.set(threadKey({ environmentId, threadId: row.threadId }), parentKey);
      // A row with a reason of its own holds its parent, at any age. An idle row vouches only
      // from a current report: the list leaves an idle subagent out, also one that failed
      // since. A thread the server has since settled asks nothing more.
      const thread = threads.get(row.threadId);
      if (
        (!current || row.reason !== "follows_parent") &&
        (thread === undefined || isActive(thread))
      ) {
        keys.add(parentKey);
      }
    }
    for (const thread of threads.values()) {
      const task = thread.delegatedFrom;
      const nestedUnder = isListedThreadLineage(thread.lineage)
        ? null
        : thread.lineage.parentThreadId;
      const parentKey =
        task !== undefined
          ? threadKey(task)
          : nestedUnder === null
            ? null
            : threadKey({ environmentId, threadId: nestedUnder });
      if (parentKey === null) continue;
      above.set(threadKey({ environmentId, threadId: thread.id }), parentKey);
      // Without a current report, nothing on this machine vouches for a thread on another one:
      // a settled task can have a thread under it that the list leaves out.
      if (task !== undefined && task.environmentId !== environmentId && !current) {
        keys.add(parentKey);
        continue;
      }
      // A settled thread still passes a hold up, but does not start one.
      if (!isActive(thread)) continue;
      const row = current ? rows?.get(thread.id) : undefined;
      if (row?.reason !== "follows_parent" || liveRevision(thread) !== row.revision) {
        keys.add(parentKey);
      }
    }
  }
  // A hold passes up the chain: the thread above a held thread waits too.
  for (const held of keys) {
    const parentKey = above.get(held);
    if (parentKey !== undefined) keys.add(parentKey);
  }
  return keys;
}

/**
 * The report, only while it is the current one. A result keeps its last success through a
 * rescan and after a failed one, and those rows must not vouch for another machine's threads.
 */
export const currentSmartCleanupReport = <E>(
  result: AsyncResult.AsyncResult<SmartCleanupReport, E>,
): SmartCleanupReport | null =>
  result._tag === "Success" && !result.waiting ? result.value : null;

/**
 * A thread is not done while a thread under it is not known to be done. So its row does not read
 * Ready, and a snooze on it is not the thing to wait for: the sidebar wakes such a thread.
 */
export function withholdForThreadsUnder(
  rows: ReadonlyMap<ThreadId, SmartCleanupRow>,
  isHeld: (threadId: ThreadId) => boolean,
): ReadonlyMap<ThreadId, SmartCleanupRow> {
  let next: Map<ThreadId, SmartCleanupRow> | null = null;
  for (const row of rows.values()) {
    const waitsOnItself = smartCleanupOutcome(row.reason) === "ready" || row.reason === "snoozed";
    if (!waitsOnItself || !isHeld(row.threadId)) continue;
    next ??= new Map(rows);
    // The merged pull request the row named is not what it waits for now.
    const { reasonPullRequestUrl: _, ...rest } = row;
    next.set(row.threadId, { ...rest, reason: "delegated_work", reasonAt: null });
  }
  return next ?? rows;
}

/**
 * A row is `changed` when its live thread's facts differ from the row's, or when a listed thread
 * left the list. An absent nested row proves nothing (the list omits idle subagents), and none is
 * ever Ready. `liveThreads` is null until the list has loaded. A thread the tag filter hides has
 * no row and is not an arrival.
 */
export function smartCleanupLiveDelta(
  rows: ReadonlyMap<ThreadId, SmartCleanupRow>,
  liveThreads: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | null,
  nowMs: number,
  isHidden: (threadId: ThreadId) => boolean = () => false,
  /** The list was loaded whole again since the scan, so no row can be told unchanged. */
  reloaded = false,
): SmartCleanupLiveDelta {
  if (liveThreads === null) return NO_DELTA;
  const changed: Array<ThreadId> = [];
  let arrivals = 0;
  for (const [threadId, live] of liveThreads) {
    const row = rows.get(threadId);
    if (row === undefined) {
      if (isActive(live) && !isHidden(threadId)) arrivals += 1;
    } else if (liveRevision(live) !== row.revision) {
      changed.push(threadId);
    }
  }
  for (const row of rows.values()) {
    const live = liveThreads.get(row.threadId);
    // A snooze that ended also outdates a nested row the list leaves out.
    if (
      (live === undefined && row.parentThreadId === null) ||
      ((live === undefined || liveRevision(live) === row.revision) &&
        (snoozeEndOf(row) ?? Infinity) <= nowMs)
    ) {
      changed.push(row.threadId);
    }
  }
  return { changed: reloaded ? Array.from(rows.keys()) : changed, arrivals };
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
    scanning: environments.some(
      (environment) => environment.status === "scanning" || environment.refreshing === true,
    ),
  };
}

/** Where the report's state comes from. The clients wire these to their own atoms. */
export interface SmartCleanupSources {
  readonly environmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<
      EnvironmentId,
      {
        readonly settings: Pick<ServerSettings, "smartCleanupEnabled">;
        readonly environment: {
          readonly capabilities: { readonly smartCleanup?: boolean | undefined };
        };
      }
    >
  >;
  /**
   * The environment's threads as its server last confirmed them. A settle, snooze or unpin
   * that a client shows before the answer must not release a row.
   */
  readonly liveThreadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>>;
  /**
   * `live` once the environment's thread list is in step with its server. A cached or empty
   * list proves nothing, so it is `pending`, or `failed` when the list could not be read.
   */
  readonly threadListStatusAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<"live" | "pending" | "failed">;
  /**
   * A number that changes each time the environment's thread list is loaded whole again. A
   * reload can drop a nested thread the list had (lists leave idle subagents out), so a
   * report from before it is out of date.
   */
  readonly threadListGenerationAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  /** Keys of the loaded threads the tag filter hides. The report lists none of them. */
  readonly hiddenThreadKeysAtom: Atom.Atom<ReadonlySet<string>>;
  /** Some environment hides tags, so a thread that is not loaded can be a hidden one. */
  readonly tagFilterActiveAtom: Atom.Atom<boolean>;
}

/**
 * The report's state, from the report of each environment and the thread lists. It has no
 * transport of its own, so it runs the same in a client and in a test.
 */
export function createSmartCleanupViewAtoms<E>(
  options: SmartCleanupSources & {
    readonly reportAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<SmartCleanupReport, E>>;
  },
) {
  const { reportAtom } = options;
  // The report on screen per environment. An inspect compares against this instead of reading
  // the query atom, which would start a scan again after the report closed.
  const shownStamps = new Map<EnvironmentId, number>();
  // Not kept alive: closing the report releases the quoted messages with it.
  const inspectedAtom = Atom.make<ReadonlyMap<string, InspectedThread>>(new Map()).pipe(
    Atom.withLabel("smart-cleanup:inspected"),
  );
  /** What the last inspect of a thread returned, while its report is the one shown. */
  const inspectedThreadAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      const entry = get(inspectedAtom).get(key);
      if (entry === undefined) return null;
      // Read through the rows, so the stamp it is compared with is the one on screen.
      get(rowsAtom(entry.environmentId));
      return entry.generatedAtMs === shownStamps.get(entry.environmentId) ? entry.result : null;
    }),
  );

  const hiddenAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const hidden = get(options.hiddenThreadKeysAtom);
      return (threadId: ThreadId) => hidden.has(threadKey({ environmentId, threadId }));
    }),
  );

  const liveListAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(options.threadListStatusAtom(environmentId)) === "live"),
  );

  /** Null until the environment's report arrives. */
  const mergedRowsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const result = get(reportAtom(environmentId));
      const current = AsyncResult.getOrElse(result, () => null);
      // Runs before each recompute and when the report closes, so a closed report shows nothing.
      get.addFinalizer(() => shownStamps.delete(environmentId));
      if (current === null) return null;
      const stamp = DateTime.toEpochMillis(current.generatedAt);
      shownStamps.set(environmentId, stamp);
      // An inspect made against an earlier report says nothing about this one.
      const own = Array.from(get(inspectedAtom).values())
        .filter((entry) => entry.environmentId === environmentId && entry.generatedAtMs === stamp)
        .map((entry) => [entry.threadId, entry.result] as const);
      return mergeSmartCleanupRows(current, own);
    }),
  );

  // The rows to list while a tag filter is on, or null while none is. The live list changes on
  // every streaming tick; this only when a row comes or goes.
  const visibleIdsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ThreadId> = [];
    return Atom.make((get) => {
      const rows = get(mergedRowsAtom(environmentId));
      if (rows === null || !get(options.tagFilterActiveAtom)) return null;
      const hidden = get(options.hiddenThreadKeysAtom);
      // Until the list loads, no thread is known to be shown.
      const live = get(liveListAtom(environmentId))
        ? get(options.liveThreadsAtom(environmentId))
        : null;
      const next =
        live === null
          ? []
          : Array.from(
              visibleSmartCleanupRows(rows, (threadId) =>
                !live.has(threadId)
                  ? "absent"
                  : hidden.has(threadKey({ environmentId, threadId }))
                    ? "hidden"
                    : "shown",
              ).keys(),
            );
      if (!arrayElementsEqual(previous, next)) previous = next;
      return previous;
    });
  });

  const rowsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const merged = get(mergedRowsAtom(environmentId));
      if (merged === null) return null;
      const visible = get(visibleIdsAtom(environmentId));
      const rows =
        visible === null
          ? merged
          : new Map(
              visible.flatMap((threadId) => {
                const row = merged.get(threadId);
                return row === undefined ? [] : [[threadId, row] as const];
              }),
            );
      const held = get(heldAtom);
      return withholdForThreadsUnder(rows, (threadId) =>
        held.has(threadKey({ environmentId, threadId })),
      );
    }),
  );

  // The list generation a scan started against: one mark for the shown report, one for a scan
  // under way. Taken at the start, because a reload before the answer shows can already have
  // dropped a thread it counts on. A rescan's own mark keeps the shown report out of date until
  // its replacement arrives. Atom values, so a report that is opened again starts without marks.
  interface ScanMarks {
    readonly shown: number | null;
    readonly pending: number | null;
  }
  const scanMarksAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ScanMarks => {
      const previous = Option.getOrNull(get.self<ScanMarks>()) ?? { shown: null, pending: null };
      const result = get(reportAtom(environmentId));
      const generation = get(options.threadListGenerationAtom(environmentId));
      const next =
        result._tag === "Initial" || result.waiting
          ? { shown: previous.shown, pending: previous.pending ?? generation }
          : { shown: previous.pending ?? previous.shown ?? generation, pending: null };
      return next.shown === previous.shown && next.pending === previous.pending ? previous : next;
    }),
  );
  // True once the thread list reloaded whole after the scan behind the shown report started.
  const reloadedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const { shown } = get(scanMarksAtom(environmentId));
      return shown !== null && shown !== get(options.threadListGenerationAtom(environmentId));
    }),
  );

  // The live list changes on every streaming tick; the delta only when a row's standing does.
  const liveDeltaAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous = NO_DELTA;
    return Atom.make((get) => {
      const rows = get(rowsAtom(environmentId));
      // A snooze ends by the clock of the machine that stores it.
      // @effect-diagnostics-next-line globalDate:off - A snooze ends at a wall-clock time.
      const nowMs = toServerClock(environmentId, Date.now());
      const next =
        rows === null
          ? NO_DELTA
          : smartCleanupLiveDelta(
              rows,
              get(liveListAtom(environmentId)) ? get(options.liveThreadsAtom(environmentId)) : null,
              nowMs,
              get(hiddenAtom(environmentId)),
              // After a reload every row is out of date. Threads that arrived still count.
              get(reloadedAtom(environmentId)),
            );
      // Nothing else recomputes this when a snooze ends. A timer cannot wait longer than 24 days.
      const nextSnoozeEnd = Math.min(
        ...Array.from(rows?.values() ?? [], (row) => snoozeEndOf(row) ?? Infinity).filter(
          (endMs) => endMs > nowMs,
        ),
      );
      if (Number.isFinite(nextSnoozeEnd)) {
        // @effect-diagnostics-next-line globalTimers:off - Runs in web and native clients, outside an Effect runtime.
        const timer = setTimeout(
          () => get.refreshSelf(),
          Math.min(nextSnoozeEnd - nowMs, MAX_TIMER_MS),
        );
        get.addFinalizer(() => clearTimeout(timer));
      }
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
    const next = get(options.connectedEnvironmentIdsAtom).filter((environmentId) => {
      const config = configs.get(environmentId);
      // Both: a server downgraded below the feature keeps the setting it stored.
      return (
        config?.settings.smartCleanupEnabled === true &&
        config.environment.capabilities.smartCleanup === true
      );
    });
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null && arrayElementsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("smart-cleanup:scanned-environments"));

  // The lists change on every streaming tick; this set only when a thread starts or ends a hold.
  let previousHeld: ReadonlySet<string> = new Set();
  const heldAtom = Atom.make((get) => {
    const scanned = new Set(get(scannedEnvironmentIdsAtom));
    const next = heldThreadKeys(
      get(options.connectedEnvironmentIdsAtom)
        .filter((environmentId) => get(liveListAtom(environmentId)))
        .map((environmentId) => ({
          environmentId,
          threads: get(options.liveThreadsAtom(environmentId)),
          // Only a machine with Smart cleanup on has a report to read.
          rows: scanned.has(environmentId) ? get(mergedRowsAtom(environmentId)) : null,
          current:
            scanned.has(environmentId) &&
            currentSmartCleanupReport(get(reportAtom(environmentId))) !== null &&
            !get(reloadedAtom(environmentId)),
        })),
    );
    if (next.size !== previousHeld.size || [...next].some((key) => !previousHeld.has(key))) {
      previousHeld = next;
    }
    return previousHeld;
  });

  const viewAtom = Atom.make((get): SmartCleanupView => {
    const connected = new Set(get(options.connectedEnvironmentIdsAtom));
    const scanned = new Set(get(scannedEnvironmentIdsAtom));
    // A row can wait on a task on any connected machine, also one with Smart cleanup off, and the
    // tag filter needs the machine's own list. So no row is listed before every list is live. A
    // list that failed is left out, as an offline machine is.
    const awaitsThreadLists = [...connected].some(
      (environmentId) => get(options.threadListStatusAtom(environmentId)) === "pending",
    );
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
        // A scan starts once its own list is live, so that it is tied to a list it can be
        // checked against.
        const ownList = get(options.threadListStatusAtom(environmentId));
        if (ownList !== "live") {
          return {
            environmentId,
            status: ownList === "failed" ? "failed" : "scanning",
            rows: NO_ROWS,
            ...NO_DELTA,
          };
        }
        const result = get(reportAtom(environmentId));
        // Read with the scan, also while other lists load: the mark is taken as the scan starts.
        get(reloadedAtom(environmentId));
        if (result._tag !== "Success" || awaitsThreadLists) {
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
          refreshing: result.waiting,
          rows: get(rowsAtom(environmentId)) ?? NO_ROWS,
          ...get(liveDeltaAtom(environmentId)),
        };
      }),
    );
  }).pipe(Atom.withLabel("smart-cleanup:view"));

  return { shownStamps, inspectedAtom, inspectedThreadAtom, scannedEnvironmentIdsAtom, viewAtom };
}

export function createSmartCleanupAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: SmartCleanupSources,
) {
  // Never cached or persisted: closing the report drops it, and opening it reads again.
  const report = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:smart-cleanup:report",
    tag: WS_METHODS.smartCleanupGetReport,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const reportAtom = (environmentId: EnvironmentId) => report({ environmentId, input: {} });

  const { shownStamps, inspectedAtom, ...view } = createSmartCleanupViewAtoms({
    ...options,
    reportAtom,
  });
  // The newest inspect under way per thread, by a number no two inspects share.
  const latestInspect = new Map<string, number>();
  // The turn of each inspect under way, by its call, so that it can leave `latestInspect` when
  // it ends in any way.
  const turnOf = new WeakMap<object, number>();
  let inspectTurns = 0;
  const inspect = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:smart-cleanup:inspect",
    tag: WS_METHODS.smartCleanupInspect,
    // Stamped when it starts: an answer that outlives its report says nothing about the next one,
    // and a slow answer must not replace the one a later inspect of the same thread already gave.
    onStart: (target) => {
      const { environmentId, input } = target;
      inspectTurns += 1;
      turnOf.set(target, inspectTurns);
      latestInspect.set(threadKey({ environmentId, threadId: input.threadId }), inspectTurns);
      return { stamp: shownStamps.get(environmentId), turn: inspectTurns };
    },
    onSuccess: ({ environmentId, input }, registry, result, started) =>
      Effect.sync(() => {
        const ref = { environmentId, threadId: input.threadId };
        const stamp = started?.stamp;
        if (
          stamp === undefined ||
          stamp !== shownStamps.get(environmentId) ||
          started?.turn !== latestInspect.get(threadKey(ref))
        ) {
          return;
        }
        // Entries of this environment's earlier reports go as the first one for a new report lands.
        const kept = Array.from(registry.get(inspectedAtom)).filter(
          ([, entry]) => entry.environmentId !== environmentId || entry.generatedAtMs === stamp,
        );
        registry.set(
          inspectedAtom,
          new Map(kept).set(threadKey(ref), { ...ref, generatedAtMs: stamp, result }),
        );
      }),
    // Turns are never reused, so an older inspect still under way finds no match and is dropped.
    // A failed inspect, and one whose answer a rescan made void, leave the map too.
    onSettled: (target) =>
      Effect.sync(() => {
        const key = threadKey({
          environmentId: target.environmentId,
          threadId: target.input.threadId,
        });
        if (latestInspect.get(key) === turnOf.get(target)) latestInspect.delete(key);
      }),
  });

  return { reportAtom, inspect, ...view };
}

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { threadRuntimeCanArchive } from "./models.ts";
import type { EnvironmentThreadShell } from "./shell.ts";
import { canSnooze, effectiveSnoozed } from "./threadSettled.ts";

export type ThreadSelectionState =
  | { readonly active: false }
  | {
      readonly active: true;
      readonly phase: "selecting" | "deleting";
      readonly selectedKeys: ReadonlySet<string>;
    };

export const IDLE_THREAD_SELECTION: ThreadSelectionState = { active: false };

export function threadSelectionKey(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
): string {
  return `${thread.environmentId}:${thread.id}`;
}

export function enterThreadSelection(initialKey?: string): ThreadSelectionState {
  return {
    active: true,
    phase: "selecting",
    selectedKeys: initialKey === undefined ? new Set<string>() : new Set<string>([initialKey]),
  };
}

export function exitThreadSelection(): ThreadSelectionState {
  return IDLE_THREAD_SELECTION;
}

/** Exits only the selection an action started from, not one the user made while it waited. */
export function exitThreadSelectionOf(
  state: ThreadSelectionState,
  keys: ReadonlySet<string>,
): ThreadSelectionState {
  return state.active &&
    state.phase === "selecting" &&
    state.selectedKeys.size === keys.size &&
    Array.from(keys).every((key) => state.selectedKeys.has(key))
    ? IDLE_THREAD_SELECTION
    : state;
}

export function beginThreadSelectionDelete(state: ThreadSelectionState): ThreadSelectionState {
  if (!state.active || state.phase === "deleting") return state;
  return { active: true, phase: "deleting", selectedKeys: state.selectedKeys };
}

export function finishThreadSelectionDelete(
  state: ThreadSelectionState,
  deletedKeys: ReadonlySet<string>,
  availableKeys?: ReadonlySet<string>,
): ThreadSelectionState {
  if (!state.active) return state;
  const base = availableKeys === undefined ? state : pruneThreadSelection(state, availableKeys);
  if (!base.active) return base;
  if (deletedKeys.size === 0) {
    return base.phase === "selecting"
      ? base
      : { active: true, phase: "selecting", selectedKeys: base.selectedKeys };
  }
  const remaining = new Set<string>();
  for (const key of base.selectedKeys) {
    if (!deletedKeys.has(key)) remaining.add(key);
  }
  return remaining.size === 0
    ? IDLE_THREAD_SELECTION
    : { active: true, phase: "selecting", selectedKeys: remaining };
}

export function toggleThreadSelection(
  state: ThreadSelectionState,
  key: string,
): ThreadSelectionState {
  if (!state.active || state.phase === "deleting") return state;
  const next = new Set(state.selectedKeys);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return { active: true, phase: "selecting", selectedKeys: next };
}

export function areAllVisibleThreadsSelected(
  state: ThreadSelectionState,
  visibleKeys: ReadonlyArray<string>,
): boolean {
  return (
    state.active &&
    visibleKeys.length > 0 &&
    visibleKeys.every((key) => state.selectedKeys.has(key))
  );
}

export function toggleSelectAllThreads(
  state: ThreadSelectionState,
  visibleKeys: ReadonlyArray<string>,
): ThreadSelectionState {
  if (!state.active || state.phase === "deleting") return state;
  if (areAllVisibleThreadsSelected(state, visibleKeys)) {
    return { active: true, phase: "selecting", selectedKeys: new Set() };
  }
  return { active: true, phase: "selecting", selectedKeys: new Set(visibleKeys) };
}

export function pruneThreadSelection(
  state: ThreadSelectionState,
  availableKeys: ReadonlySet<string>,
): ThreadSelectionState {
  if (!state.active || state.selectedKeys.size === 0) return state;
  let changed = false;
  const next = new Set<string>();
  for (const key of state.selectedKeys) {
    if (availableKeys.has(key)) next.add(key);
    else changed = true;
  }
  return changed ? { active: true, phase: state.phase, selectedKeys: next } : state;
}

export type BulkPrimaryThreadAction = "settle" | "unsettle" | "archive" | null;
export type BulkSecondaryThreadAction = "snooze" | "unsnooze";

export interface BulkThreadActionsPlan {
  readonly selectedThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly settle: ReadonlyArray<EnvironmentThreadShell>;
  readonly unsettle: ReadonlyArray<EnvironmentThreadShell>;
  readonly snooze: ReadonlyArray<EnvironmentThreadShell>;
  readonly unsnooze: ReadonlyArray<EnvironmentThreadShell>;
  readonly pin: ReadonlyArray<EnvironmentThreadShell>;
  readonly unpin: ReadonlyArray<EnvironmentThreadShell>;
  readonly regenerateTitle: ReadonlyArray<EnvironmentThreadShell>;
  readonly markUnread: ReadonlyArray<EnvironmentThreadShell>;
  readonly archive: ReadonlyArray<EnvironmentThreadShell>;
  readonly delete: ReadonlyArray<EnvironmentThreadShell>;
  readonly primaryAction: BulkPrimaryThreadAction;
  readonly secondaryAction: BulkSecondaryThreadAction;
}

/**
 * A stopped or cancelled run and a scheduled check that said nothing have no result of their own
 * to mark unread, so the menus leave the action out after one.
 */
export function canMarkThreadUnread(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "runtime" | "source">,
): boolean {
  const run = thread.latestRun;
  return (
    run?.completedAt != null &&
    run.status !== "interrupted" &&
    run.status !== "cancelled" &&
    thread.source.latestRunQuiet !== true &&
    threadRuntimeCanArchive(thread.runtime)
  );
}

export function resolveBulkThreadActions(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly now: string;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinningEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly titleRegenerationEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly canOperateEnvironment: (environmentId: EnvironmentId) => boolean;
  readonly isTriageAllowed: (environmentId: EnvironmentId) => boolean;
  readonly queuedThreadKeys?: ReadonlySet<string>;
}): BulkThreadActionsPlan {
  const settle: EnvironmentThreadShell[] = [];
  const unsettle: EnvironmentThreadShell[] = [];
  const snooze: EnvironmentThreadShell[] = [];
  const unsnooze: EnvironmentThreadShell[] = [];
  const pin: EnvironmentThreadShell[] = [];
  const unpin: EnvironmentThreadShell[] = [];
  const regenerateTitle: EnvironmentThreadShell[] = [];
  const markUnread: EnvironmentThreadShell[] = [];
  const archive: EnvironmentThreadShell[] = [];
  const deleteTargets: EnvironmentThreadShell[] = [];

  for (const thread of input.threads) {
    const envId = thread.environmentId;
    const key = threadSelectionKey(thread);
    const canOperate = input.canOperateEnvironment(envId);
    const canTriage = canOperate || input.isTriageAllowed(envId);
    const settlementSupported = input.settlementEnvironmentIds.has(envId);
    const snoozeSupported = input.snoozeEnvironmentIds.has(envId);
    const pinningSupported = input.pinningEnvironmentIds.has(envId);
    const titleRegenSupported = input.titleRegenerationEnvironmentIds.has(envId);
    const isSnoozed = snoozeSupported && effectiveSnoozed(thread, { now: input.now });

    if (canTriage && settlementSupported) {
      if (thread.settledOverride === "settled") {
        if (input.queuedThreadKeys?.has(key) !== true) unsettle.push(thread);
      } else {
        settle.push(thread);
      }
    }
    if (canTriage && snoozeSupported) {
      if (isSnoozed) unsnooze.push(thread);
      if (canSnooze(thread, { now: input.now })) snooze.push(thread);
    }
    if (canOperate && pinningSupported) {
      if (thread.pinnedAt != null) unpin.push(thread);
      else pin.push(thread);
    }
    if (canOperate && titleRegenSupported && thread.titleRegeneration == null) {
      regenerateTitle.push(thread);
    }
    if (canOperate && canMarkThreadUnread(thread)) {
      markUnread.push(thread);
    }
    if (canOperate && threadRuntimeCanArchive(thread.runtime)) {
      archive.push(thread);
    }
    if (canOperate) {
      deleteTargets.push(thread);
    }
  }

  const primaryAction: BulkPrimaryThreadAction =
    settle.length > 0
      ? "settle"
      : unsettle.length > 0
        ? "unsettle"
        : archive.length > 0 &&
            input.threads.every(
              (thread) => !input.settlementEnvironmentIds.has(thread.environmentId),
            )
          ? "archive"
          : null;

  const secondaryAction: BulkSecondaryThreadAction =
    input.threads.length > 0 && unsnooze.length === input.threads.length ? "unsnooze" : "snooze";

  return {
    selectedThreads: input.threads,
    settle,
    unsettle,
    snooze,
    unsnooze,
    pin,
    unpin,
    regenerateTitle,
    markUnread,
    archive,
    delete: deleteTargets,
    primaryAction,
    secondaryAction,
  };
}

export interface BulkArchiveDecision {
  readonly eligible: ReadonlyArray<EnvironmentThreadShell>;
  readonly refused: ReadonlyArray<"permission" | "working">;
}

/**
 * Asks about a bulk archive, then checks every thread again as it is after the answer. Null when
 * the user declined, or when the same selection is still being asked about.
 */
export async function decideBulkArchive(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** Selections still being asked about; the caller keeps one set for all its requests. */
  readonly pending: Set<string>;
  readonly liveThread: (thread: EnvironmentThreadShell) => EnvironmentThreadShell;
  readonly hasPermission: (thread: EnvironmentThreadShell) => boolean;
  readonly confirm: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<boolean>;
}): Promise<BulkArchiveDecision | null> {
  const { threads, pending, liveThread, hasPermission, confirm } = input;
  const request = threads.map(threadSelectionKey).join("\n");
  if (threads.length === 0 || pending.has(request)) return null;
  pending.add(request);
  try {
    const asked = threads.filter(
      (thread) => hasPermission(thread) && threadRuntimeCanArchive(thread.runtime),
    );
    if (!(await confirm(asked))) return null;
    const eligible: EnvironmentThreadShell[] = [];
    const refused: Array<"permission" | "working"> = [];
    for (const thread of threads) {
      const live = liveThread(thread);
      if (!hasPermission(live)) refused.push("permission");
      // A thread that was working had no part in the question, so its terminals were not named.
      else if (!threadRuntimeCanArchive(thread.runtime) || !threadRuntimeCanArchive(live.runtime))
        refused.push("working");
      else eligible.push(live);
    }
    return { eligible, refused };
  } finally {
    pending.delete(request);
  }
}

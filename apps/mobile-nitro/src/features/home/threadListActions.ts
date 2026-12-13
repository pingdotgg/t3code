import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { getThreadListV2OrderedSection } from "@t3tools/client-runtime/state/thread-list";
import {
  createPendingThreadOrder,
  createThreadMovePlanner,
  threadDropLifecycle,
  type ThreadMoveDestination,
} from "@t3tools/client-runtime/state/thread-order";
import { canSnooze, resolveCustomSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { pinOrderKeyBetween } from "@t3tools/client-runtime/state/thread-sort";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import {
  environmentShell,
  forgetDeletedSandboxEnvironment,
  isDeletedSandboxEnvironment,
} from "../../state/environments.ts";
import { readPreferences } from "../../state/preferences.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, readEnvironmentScope } from "../../state/server.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentServerConfigsAtom,
} from "../../state/threadList.ts";
import {
  beginPendingThreadOrder,
  getPendingThreadOrder,
  threadDropBusyAtom,
} from "../../state/threadOrder.ts";
import {
  environmentThreadShells,
  evictEnvironmentThreadCache,
  showLatestThreadRows,
  steadyNavigationThreadShellsAtom,
  steadyShellsHoldingAtom,
  steadyShellsHoldingEnvironmentIdsAtom,
  threadEnvironment,
} from "../../state/threads.ts";
import { alert, chooseOption, confirm, impactHaptic, pickDate, prompt } from "../../ui/uikit.ts";
import { showThreadUndoNotice } from "./threadUndoNotice.ts";

// apps/mobile's useThreadListActions, as plain functions: Nitro's list rows call them from
// native menus and swipes, outside React.

type Thread = EnvironmentThreadShell;
type ListAction = "archive" | "delete" | "settle" | "unsettle";

const threadKey = (thread: Pick<Thread, "environmentId" | "id">) =>
  `${thread.environmentId}:${thread.id}`;

const ACTION_FAILURE_TITLES: Record<ListAction, string> = {
  archive: msg("Could not archive thread"),
  delete: msg("Could not delete thread"),
  settle: msg("Could not settle thread"),
  unsettle: msg("Could not un-settle thread"),
};

const ACTION_FAILURES: Record<ListAction, string> = {
  archive: msg("The thread could not be archived."),
  delete: msg("The thread could not be deleted."),
  settle: msg("The thread could not be settled."),
  unsettle: msg("The thread could not be un-settled."),
};

function failureText(cause: Cause.Cause<unknown>, fallback: string): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : fallback;
}

function configLoaded(thread: Thread) {
  return appAtomRegistry.get(environmentServerConfigsAtom).has(thread.environmentId);
}

/** The host answered and does not grant the scope. */
function scopeDenied(thread: Thread) {
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(thread.environmentId));
  return (
    AsyncResult.isSuccess(session) &&
    !readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)
  );
}

type PermissionMode = "operate" | "triage" | "archiveOrDelete";

function hasPermission(thread: Thread, mode: PermissionMode | boolean = "operate"): boolean {
  const permissionMode: PermissionMode =
    mode === true ? "triage" : mode === false ? "operate" : mode;
  if (permissionMode === "archiveOrDelete" && isDeletedSandboxEnvironment(thread.environmentId)) {
    return true;
  }
  return permissionMode === "triage"
    ? !scopeDenied(thread)
    : readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
}

/** Settle, snooze and their undo queue offline, so `triage` allows them until the host refuses. */
function checkPermission(
  thread: Thread,
  title: string,
  mode: PermissionMode | boolean = "operate",
): boolean {
  if (hasPermission(thread, mode)) {
    return true;
  }
  alert(title, m(msg("This connection cannot change threads.")));
  return false;
}

function deduplicateLiveThreads(threads: ReadonlyArray<Thread>): Thread[] {
  const seen = new Set<string>();
  const result: Thread[] = [];
  for (const input of threads) {
    const thread = liveThread(input);
    const key = threadKey(thread);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(thread);
  }
  return result;
}

/** The list can hold an older row while it waits to show; act on the live one. */
function liveThread(thread: Thread): Thread {
  return (
    appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .find((row) => row.id === thread.id && row.environmentId === thread.environmentId) ?? thread
  );
}

const pendingActions = new Map<string, ListAction>();

async function executeAction(
  action: ListAction,
  thread: Thread,
  options: {
    readonly onStarted?: () => void;
    readonly restoreUnsettledAt?: string | null;
    readonly onSucceeded?: (value: unknown) => void;
  } = {},
): Promise<boolean> {
  const title = m(ACTION_FAILURE_TITLES[action]);
  const isArchiveOrDelete = action === "archive" || action === "delete";
  const permissionMode: PermissionMode =
    action === "settle" || action === "unsettle" ? "triage" : "archiveOrDelete";
  if (!checkPermission(thread, title, permissionMode)) return false;
  const key = threadKey(thread);
  // Drop only a repeat of the latest pending action; Settle → Un-settle → Settle must all send.
  if (pendingActions.get(key) === action) return false;
  pendingActions.set(key, action);
  impactHaptic();
  const succeeded = await (async () => {
    if ((action === "settle" || action === "unsettle") && !configLoaded(thread)) {
      alert(
        title,
        m(
          msg(
            "This environment's server does not support settling yet. Update the server to use Settle.",
          ),
        ),
      );
      return false;
    }
    const deletedSandbox = isArchiveOrDelete && isDeletedSandboxEnvironment(thread.environmentId);
    if (action === "archive" && !deletedSandbox && !threadRuntimeCanArchive(thread.runtime)) {
      alert(title, m(msg("This thread is working. Interrupt it first, then try again.")));
      return false;
    }
    if (action === "unsettle") ThreadUndo.invalidate("settle", key);
    options.onStarted?.();
    if (deletedSandbox) {
      const localCommand =
        action === "archive"
          ? environmentShell.archiveLocalThread
          : environmentShell.deleteLocalThread;
      const localResult = await runAtomCommand(
        appAtomRegistry,
        localCommand,
        { environmentId: thread.environmentId, threadId: thread.id },
        { reportFailure: false },
      );
      if (localResult._tag === "Failure") {
        alert(title, failureText(localResult.cause, m(ACTION_FAILURES[action])));
        return false;
      }
      options.onSucceeded?.(localResult.value);
      for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
      if (action === "delete") {
        for (const deletedId of new Set([thread.id, ...localResult.value.removedThreadIds])) {
          const deletedKey = `${thread.environmentId}:${deletedId}`;
          for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, deletedKey);
          evictEnvironmentThreadCache(thread.environmentId, deletedId);
        }
        if (localResult.value.remainingThreadCount === 0) {
          void forgetDeletedSandboxEnvironment(thread.environmentId);
        }
      }
      return true;
    }
    const target = { environmentId: thread.environmentId, input: { threadId: thread.id } };
    const result =
      action === "unsettle"
        ? await runAtomCommand(appAtomRegistry, threadEnvironment.unsettle, {
            environmentId: thread.environmentId,
            input: {
              threadId: thread.id,
              // "user" pins the thread active until real activity clears it server-side.
              reason: "user",
              ...(options.restoreUnsettledAt === undefined
                ? {}
                : { restoreUnsettledAt: options.restoreUnsettledAt }),
            },
          })
        : await runAtomCommand(
            appAtomRegistry,
            action === "settle"
              ? threadEnvironment.settle
              : action === "archive"
                ? threadEnvironment.archive
                : threadEnvironment.delete,
            target,
            { reportFailure: false },
          );
    if (result._tag === "Failure") {
      alert(title, failureText(result.cause, m(ACTION_FAILURES[action])));
      return false;
    }
    options.onSucceeded?.(result.value);
    if (action === "archive" || action === "delete") {
      for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
    }
    return true;
  })();
  if (pendingActions.get(key) === action) pendingActions.delete(key);
  return succeeded;
}

async function runUndoPlan(
  thread: Thread,
  action: "Settled" | "Snoozed" | "Unpinned",
  plan: ThreadUndo.ThreadUndoPlan,
) {
  let cancelledOnDevice = false;
  await ThreadUndo.executeThreadUndo(
    plan,
    async (step) => {
      if (cancelledOnDevice && !ThreadUndo.restoresAfterDeviceCancel(step, liveThread(thread))) {
        return true;
      }
      switch (step.action) {
        case "unsettle":
          return executeAction("unsettle", thread, {
            restoreUnsettledAt: step.restoreUnsettledAt,
            onSucceeded: (value) => {
              cancelledOnDevice = ThreadUndo.cancelledOnDevice(value);
            },
          });
        case "unsnooze":
          return unsnoozeThread(thread);
        case "pin":
          return pinThread(thread, step.orderKey);
        case "reorderActive": {
          const result = await runAtomCommand(
            appAtomRegistry,
            threadEnvironment.reorderActive,
            {
              environmentId: thread.environmentId,
              input: { threadId: thread.id, orderKey: step.orderKey },
            },
            { reportFailure: false },
          );
          if (result._tag === "Failure") throw Cause.squash(result.cause);
          return true;
        }
        case "snooze": {
          if (Date.parse(step.snoozedUntil) <= Date.now()) {
            return action === "Snoozed" ? unsnoozeThread(thread) : true;
          }
          const title =
            action === "Snoozed"
              ? m(msg("Could not restore snooze"))
              : action === "Unpinned"
                ? m(msg("Could not undo unpin"))
                : m(msg("Could not undo settle"));
          if (!checkPermission(thread, title, true)) return false;
          const result = await runAtomCommand(
            appAtomRegistry,
            threadEnvironment.snooze,
            {
              environmentId: thread.environmentId,
              input: { threadId: thread.id, snoozedUntil: step.snoozedUntil },
            },
            { reportFailure: false },
          );
          if (result._tag === "Failure") {
            const error = Cause.squash(result.cause);
            if (ThreadUndo.isExpiredSnoozeRestoreFailure(error, step.snoozedUntil)) {
              return action === "Snoozed" ? unsnoozeThread(thread) : true;
            }
            alert(
              m(msg("Could not restore snooze")),
              failureText(result.cause, m(msg("The thread could not be snoozed."))),
            );
            return false;
          }
          return true;
        }
      }
    },
    (result) => result,
  );
}

function offerUndo(
  thread: Thread,
  action: "Settled" | "Snoozed" | "Unpinned",
  claim: ReturnType<typeof ThreadUndo.begin>,
  plan: ThreadUndo.ThreadUndoPlan,
  sequence: number,
) {
  showThreadUndoNotice({
    action,
    sequence,
    claim,
    undo: async () => {
      try {
        await runUndoPlan(thread, action, plan);
      } catch (error) {
        alert(
          m(msg("Could not undo thread action")),
          error instanceof Error
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("Try again.")),
        );
      }
    },
  });
}

function offerBulkUndo(
  entries: ReadonlyArray<{
    readonly thread: Thread;
    readonly claim: ReturnType<typeof ThreadUndo.begin>;
    readonly plan: ThreadUndo.ThreadUndoPlan;
  }>,
  action: "Settled" | "Snoozed" | "Unpinned",
  sequence: number,
) {
  const currentEntries = entries.filter((entry) => entry.claim.isCurrent());
  if (currentEntries.length === 0) return;
  if (currentEntries.length === 1) {
    const only = currentEntries[0]!;
    offerUndo(only.thread, action, only.claim, only.plan, sequence);
    return;
  }
  let activeEntries = currentEntries;
  const claim = {
    isCurrent: () => currentEntries.some((entry) => entry.claim.isCurrent()),
    finish: () => {
      activeEntries = currentEntries.filter((entry) => entry.claim.isCurrent());
      for (const entry of currentEntries) entry.claim.finish();
    },
  };
  showThreadUndoNotice({
    action,
    count: currentEntries.length,
    sequence,
    claim,
    undo: async () => {
      try {
        await Promise.all(
          activeEntries.map((entry) => runUndoPlan(entry.thread, action, entry.plan)),
        );
      } catch (error) {
        alert(
          m(msg("Could not undo thread action")),
          error instanceof Error
            ? (errorDisplayMessage(error, m) ?? error.message)
            : m(msg("Try again.")),
        );
      }
    },
  });
}

export function archiveThread(thread: Thread) {
  return executeAction("archive", liveThread(thread));
}

export async function confirmDeleteThread(thread: Thread) {
  const live = liveThread(thread);
  if (!checkPermission(live, m(ACTION_FAILURE_TITLES.delete), "archiveOrDelete")) return false;
  const confirmed = await confirm({
    title: m(msg("Delete thread?")),
    message: m(
      msg`“${{ title: live.title }}” will be permanently deleted, including its terminal history.`,
    ),
    confirmText: m(msg({ context: "verb, confirms deleting a thread" })`Delete`),
    destructive: true,
  });
  return confirmed && executeAction("delete", live);
}

export async function settleThread(input: Thread) {
  const thread = liveThread(input);
  const key = threadKey(thread);
  const plan = ThreadUndo.planThreadUndo("settle", thread);
  const sequence = ThreadUndo.nextSequence();
  let claim: ReturnType<typeof ThreadUndo.begin> | undefined;
  const succeeded = await executeAction("settle", thread, {
    onStarted: () => {
      ThreadUndo.invalidate("pin", key);
      ThreadUndo.invalidate("snooze", key);
      claim = ThreadUndo.begin("settle", key);
    },
  });
  if (claim) {
    if (succeeded) offerUndo(thread, "Settled", claim, plan, sequence);
    else claim.finish();
  }
  return succeeded;
}

export function unsettleThread(thread: Thread) {
  return executeAction("unsettle", liveThread(thread));
}

const SNOOZE_UNITS = [
  { unit: "minutes", title: msg("Minutes"), prompt: msg("Snooze for how many minutes?") },
  { unit: "hours", title: msg("Hours"), prompt: msg("Snooze for how many hours?") },
  { unit: "days", title: msg("Days"), prompt: msg("Snooze for how many days?") },
] as const;

/**
 * apps/mobile's CustomSnoozeSheet: a date and time, or a duration from now. Resolves the wake
 * time, or undefined when cancelled.
 */
export async function chooseCustomSnooze(): Promise<string | undefined> {
  const mode = await chooseOption(m(msg("Custom snooze")), [
    { title: m(msg("Date and time")), selected: false },
    { title: m(msg("Duration")), selected: false },
  ]);
  if (mode === 0) {
    const now = new Date();
    return pickDate({
      title: m(msg("Snooze until")),
      confirmText: m(msg({ context: "verb, confirm button" })`Snooze`),
      initial: new Date(now.getTime() + 3_600_000),
      minimum: now,
    });
  }
  if (mode !== 1) return undefined;
  const unit =
    SNOOZE_UNITS[
      await chooseOption(
        m(msg({ context: "title of a list of duration units" })`Snooze for`),
        SNOOZE_UNITS.map(({ title }) => ({ title: m(title), selected: false })),
      )
    ];
  if (unit === undefined) return undefined;
  const amount = await prompt({
    title: m(unit.prompt),
    initialValue: "2",
    confirmText: m(msg({ context: "verb, confirm button" })`Snooze`),
  });
  if (amount === undefined) return undefined;
  const snoozedUntil = resolveCustomSnooze(
    { mode: "duration", amount: amount.trim(), unit: unit.unit },
    new Date(),
  );
  if (snoozedUntil === null) {
    alert(m(msg("Could not snooze thread")), m(msg("Enter a positive duration.")));
    return undefined;
  }
  return snoozedUntil;
}

const snoozesInFlight = new Set<string>();

export async function snoozeThread(input: Thread, snoozedUntil: string) {
  const thread = liveThread(input);
  const title = m(msg("Could not snooze thread"));
  if (!checkPermission(thread, title, true)) return false;
  const key = threadKey(thread);
  if (snoozesInFlight.has(key)) return false;
  snoozesInFlight.add(key);
  try {
    if (!configLoaded(thread)) {
      alert(
        title,
        m(
          msg(
            "This environment's server does not support snoozing yet. Update the server to use Snooze.",
          ),
        ),
      );
      return false;
    }
    if (!canSnooze(thread, { now: new Date().toISOString() })) {
      alert(
        title,
        thread.hasPendingApprovals || thread.pendingSubagentRequest != null
          ? m(
              msg(
                "This thread is waiting on you. Respond to the pending request before snoozing it.",
              ),
            )
          : m(msg("This thread is still starting a turn. Try again once it's running.")),
      );
      return false;
    }
    impactHaptic();
    const sequence = ThreadUndo.nextSequence();
    const plan = ThreadUndo.planThreadUndo("snooze", thread);
    // Pinning clears snooze on the server, so older Unpinned/Settled undos must not re-pin over this snooze.
    ThreadUndo.invalidate("pin", key);
    ThreadUndo.invalidate("settle", key);
    const claim = ThreadUndo.begin("snooze", key);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.snooze,
      { environmentId: thread.environmentId, input: { threadId: thread.id, snoozedUntil } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      claim.finish();
      alert(title, failureText(result.cause, m(msg("The thread could not be snoozed."))));
      return false;
    }
    offerUndo(thread, "Snoozed", claim, plan, sequence);
    return true;
  } finally {
    snoozesInFlight.delete(key);
  }
}

export async function unsnoozeThread(input: Thread) {
  const thread = liveThread(input);
  const title = m(msg("Could not wake thread"));
  if (!checkPermission(thread, title, true)) return false;
  const key = threadKey(thread);
  if (snoozesInFlight.has(key)) return false;
  snoozesInFlight.add(key);
  try {
    if (!configLoaded(thread)) {
      alert(
        title,
        m(
          msg(
            "This environment's server does not support snoozing yet. Update the server to wake this thread.",
          ),
        ),
      );
      return false;
    }
    impactHaptic();
    ThreadUndo.invalidate("snooze", key);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.unsnooze,
      { environmentId: thread.environmentId, input: { threadId: thread.id, reason: "user" } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      alert(title, failureText(result.cause, m(msg("The thread could not be woken."))));
      return false;
    }
    return true;
  } finally {
    snoozesInFlight.delete(key);
  }
}

export async function pinThread(input: Thread, restoreOrderKey?: string | null) {
  const thread = liveThread(input);
  const title = m(msg("Could not pin thread"));
  if (!checkPermission(thread, title)) return false;
  if (!configLoaded(thread)) {
    alert(
      title,
      m(
        msg(
          "This environment's server does not support pinning yet. Update the server to use Pin.",
        ),
      ),
    );
    return false;
  }
  impactHaptic();
  let firstKey: string | null = null;
  for (const shell of appAtomRegistry.get(environmentThreadShells.threadShellsAtom)) {
    if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
    if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
  }
  const orderKey =
    restoreOrderKey === undefined
      ? (pinOrderKeyBetween(null, firstKey) ?? undefined)
      : (restoreOrderKey ?? undefined);
  const key = threadKey(thread);
  // Pinning clears snooze, so older Settled or Snoozed undos would fight this pin.
  for (const kind of ["pin", "settle", "snooze"]) ThreadUndo.invalidate(kind, key);
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.pin,
    {
      environmentId: thread.environmentId,
      input: { threadId: thread.id, ...(orderKey === undefined ? {} : { orderKey }) },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    alert(title, failureText(result.cause, m(msg("The thread could not be pinned."))));
    return false;
  }
  return true;
}

export async function unpinThread(input: Thread) {
  const thread = liveThread(input);
  const title = m(msg("Could not unpin thread"));
  if (!checkPermission(thread, title)) return false;
  if (!configLoaded(thread)) {
    alert(
      title,
      m(
        msg(
          "This environment's server does not support pinning yet. Update the server to use Pin.",
        ),
      ),
    );
    return false;
  }
  impactHaptic();
  const sequence = ThreadUndo.nextSequence();
  const plan = ThreadUndo.planThreadUndo("unpin", thread);
  const claim = ThreadUndo.begin("pin", threadKey(thread));
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.unpin,
    { environmentId: thread.environmentId, input: { threadId: thread.id } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    claim.finish();
    alert(title, failureText(result.cause, m(msg("The thread could not be unpinned."))));
    return false;
  }
  offerUndo(thread, "Unpinned", claim, plan, sequence);
  return true;
}

export async function setThreadAutoSettle(input: Thread, enabled: boolean) {
  const thread = liveThread(input);
  const title = m(msg("Could not update auto-settle"));
  const capabilities = appAtomRegistry.get(environmentServerConfigsAtom).get(thread.environmentId)
    ?.environment.capabilities;
  if (capabilities?.threadAutoSettleOptOut !== true) {
    alert(
      title,
      m(
        msg(
          "This environment's server does not support turning auto-settle off per thread yet. Update the server to use it.",
        ),
      ),
    );
    return false;
  }
  impactHaptic();
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setAutoSettle,
    { environmentId: thread.environmentId, input: { threadId: thread.id, enabled } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    alert(
      title,
      failureText(result.cause, m(msg("The auto-settle setting could not be changed."))),
    );
    return false;
  }
  return true;
}

const titleRegenerationsInFlight = new Set<string>();

export async function regenerateThreadTitle(input: Thread) {
  const thread = liveThread(input);
  const title = m(msg("Could not regenerate title"));
  if (!checkPermission(thread, title)) return false;
  const key = threadKey(thread);
  if (thread.titleRegeneration != null || titleRegenerationsInFlight.has(key)) return false;
  if (!configLoaded(thread)) {
    alert(
      title,
      m(
        msg(
          "This environment's server does not support title regeneration yet. Update the server to regenerate thread titles.",
        ),
      ),
    );
    return false;
  }
  titleRegenerationsInFlight.add(key);
  impactHaptic();
  try {
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.regenerateTitle,
      { environmentId: thread.environmentId, input: { threadId: thread.id } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      alert(title, failureText(result.cause, m(msg("The thread title could not be regenerated."))));
      return false;
    }
    if (result.value?.status === "failed") {
      alert(title, result.value.message ?? m(msg("The thread title could not be regenerated.")));
      return false;
    }
    return true;
  } finally {
    titleRegenerationsInFlight.delete(key);
  }
}

export async function renameThread(input: Thread) {
  const thread = liveThread(input);
  const entered = await prompt({
    title: m(msg("Rename thread")),
    initialValue: thread.title,
    confirmText: m(msg({ context: "verb, confirms renaming a thread" })`Rename`),
  });
  if (entered === undefined) return;
  const title = entered.trim();
  if (title.length === 0) {
    alert(m(msg("Could not rename thread")), m(msg("Thread title cannot be empty.")));
    return;
  }
  if (title === thread.title) return;
  impactHaptic();
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.updateMetadata,
    { environmentId: thread.environmentId, input: { threadId: thread.id, title } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    alert(
      m(msg("Could not rename thread")),
      failureText(result.cause, m(msg("The thread could not be renamed."))),
    );
  }
}

export function markThreadUnread(thread: Thread) {
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.markUnread,
    { environmentId: thread.environmentId, input: { threadId: thread.id } },
    { reportFailure: false },
  );
}

/** apps/mobile's turnThreadIntoProject: promotes a No project thread's folder to a project. */
export async function turnThreadIntoProject(thread: Thread) {
  const title = m(msg("Could not turn thread into a project"));
  if (!checkPermission(thread, title)) return;
  impactHaptic();
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.createFromThread,
    { environmentId: thread.environmentId, input: { threadId: thread.id } },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !Cause.hasInterruptsOnly(result.cause)) {
    alert(title, failureText(result.cause, m(msg("Try again."))));
  }
}

/** Dismisses a row's Woke badge by visiting the thread at the time it woke. */
export function acknowledgeWoke(thread: Thread, wokeAt: string) {
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.visit,
    { environmentId: thread.environmentId, input: { threadId: thread.id, visitedAt: wokeAt } },
    { reportFailure: false },
  );
}

/**
 * Moves a thread within its section or across sections (pin, unpin, wake, unsettle, settle),
 * planned against the whole section. Keeps the row in place while commands are in flight.
 */
export async function moveThread(input: Thread, direction: ThreadMoveDestination) {
  const thread = liveThread(input);
  const title = m(msg("Could not move thread"));
  if (!checkPermission(thread, title) || thread.archivedAt !== null) return false;
  if (getPendingThreadOrder() !== null || appAtomRegistry.get(threadDropBusyAtom)) return false;
  // Held rows could carry a pin or an order key that the server has replaced, so a move
  // first shows the latest rows. A replay still holds rows until it is live: a move waits
  // for its own environment's, and leaves another replaying environment's rows as they are.
  if (appAtomRegistry.get(steadyShellsHoldingAtom)) showLatestThreadRows();
  const holding = appAtomRegistry.get(steadyShellsHoldingEnvironmentIdsAtom);
  if (holding.has(thread.environmentId)) return false;
  const section =
    typeof direction === "object" && direction.section !== undefined
      ? direction.section
      : thread.pinnedAt != null
        ? "pinned"
        : "active";
  if (section === "settled") {
    if (!configLoaded(thread)) return false;
    appAtomRegistry.set(threadDropBusyAtom, true);
    const settled = await settleThread(thread);
    appAtomRegistry.set(threadDropBusyAtom, false);
    return settled;
  }
  const prefs = readPreferences();
  if (
    section === "active" &&
    (prefs.boringSidebarEnabled || prefs.workingShelfEnabled || prefs.sortThreadsByProject)
  ) {
    if (!configLoaded(thread)) return false;
    const lifecycle = threadDropLifecycle(thread, "active", new Date().toISOString());
    if (!lifecycle.unpin && !lifecycle.unsettle && !lifecycle.unsnooze) return false;
    appAtomRegistry.set(threadDropBusyAtom, true);
    const moved =
      (!lifecycle.unpin || (await unpinThread(thread))) &&
      (!lifecycle.unsettle || (await unsettleThread(thread))) &&
      (!lifecycle.unsnooze || (await unsnoozeThread(thread)));
    appAtomRegistry.set(threadDropBusyAtom, false);
    return moved;
  }
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const connected = new Set(appAtomRegistry.get(connectedEnvironmentIdsAtom));
  if (!connected.has(thread.environmentId)) return false;
  if (!configs.has(thread.environmentId)) {
    alert(
      title,
      m(
        msg(
          "This environment's server does not support reordering these threads. Update the server to arrange them.",
        ),
      ),
    );
    return false;
  }
  const shells = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const loaded = new Set(configs.keys());
  const nowIso = new Date().toISOString();
  const ordered = getThreadListV2OrderedSection({
    threads: appAtomRegistry.get(steadyNavigationThreadShellsAtom),
    section,
    now: nowIso,
    settlementEnvironmentIds: loaded,
    snoozeEnvironmentIds: loaded,
  });
  const assignments = createThreadMovePlanner({
    allThreads: shells,
    ordered,
    section,
    reorderableEnvironmentIds: new Set(
      [...loaded].filter((id) => connected.has(id) && !holding.has(id)),
    ),
  })(threadKey(thread), direction);
  if (assignments === null) return false;
  const lifecycle = threadDropLifecycle(thread, section, nowIso);
  const crossSection = !ordered.some(
    (row) => row.id === thread.id && row.environmentId === thread.environmentId,
  );
  const shellByKey = new Map(shells.map((shell) => [threadKey(shell), shell]));
  for (const assignment of assignments) {
    const target = shellByKey.get(assignment.id);
    if (target !== undefined && !checkPermission(target, title)) return false;
  }
  impactHaptic();
  appAtomRegistry.set(threadDropBusyAtom, true);
  const pending = crossSection
    ? null
    : beginPendingThreadOrder(
        createPendingThreadOrder({
          section,
          ordered,
          movedId: threadKey(thread),
          direction,
          assignments,
        }),
      );
  const moved = await (async () => {
    if (crossSection) {
      const key = threadKey(thread);
      if (section === "pinned") {
        const orderKey = assignments.find(({ id }) => id === key)?.orderKey;
        for (const kind of ["pin", "settle", "snooze"]) ThreadUndo.invalidate(kind, key);
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.pin,
          {
            environmentId: thread.environmentId,
            input: { threadId: thread.id, ...(orderKey === undefined ? {} : { orderKey }) },
          },
          { reportFailure: false },
        );
        if (result._tag === "Failure") {
          alert(
            m(msg("Could not pin thread")),
            failureText(result.cause, m(msg("The thread could not be pinned."))),
          );
          return false;
        }
      } else {
        if (lifecycle.unpin && !(await unpinThread(thread))) return false;
        if (lifecycle.unsettle && !(await unsettleThread(thread))) return false;
        if (lifecycle.unsnooze && !(await unsnoozeThread(thread))) return false;
      }
    }
    const skipSelfPinned = crossSection && section === "pinned" && thread.pinnedAt == null;
    const filtered = skipSelfPinned
      ? assignments.filter(({ id }) => id !== threadKey(thread))
      : assignments;
    return sendMoves(filtered, shellByKey, section, title, pending);
  })();
  if (moved) pending?.complete();
  else pending?.cancel();
  appAtomRegistry.set(threadDropBusyAtom, false);
  return moved;
}

async function sendMoves(
  assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>,
  shellByKey: ReadonlyMap<string, Thread>,
  section: "pinned" | "active",
  title: string,
  pending: ReturnType<typeof beginPendingThreadOrder> | null,
) {
  for (const assignment of assignments) {
    const target = shellByKey.get(assignment.id);
    if (target === undefined) continue;
    if (pending !== null && !pending.isPending()) return false;
    ThreadUndo.invalidate("pin", threadKey(target));
    const result = await runAtomCommand(
      appAtomRegistry,
      section === "pinned" ? threadEnvironment.reorderPin : threadEnvironment.reorderActive,
      {
        environmentId: target.environmentId,
        input: { threadId: target.id, orderKey: assignment.orderKey },
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      alert(title, failureText(result.cause, m(msg("The thread could not be moved."))));
      return false;
    }
  }
  return true;
}

export async function settleThreads(inputThreads: ReadonlyArray<Thread>): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    if (thread.settledOverride === "settled") continue;
    if (!hasPermission(thread, true)) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (!configLoaded(thread)) {
      failures.push(
        m(
          msg(
            "This environment's server does not support settling yet. Update the server to use Settle.",
          ),
        ),
      );
      continue;
    }
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  const sequence = ThreadUndo.nextSequence();
  const succeeded: {
    readonly thread: Thread;
    readonly claim: ReturnType<typeof ThreadUndo.begin>;
    readonly plan: ThreadUndo.ThreadUndoPlan;
  }[] = [];
  await Promise.all(
    eligible.map(async (thread) => {
      const key = threadKey(thread);
      const plan = ThreadUndo.planThreadUndo("settle", thread);
      ThreadUndo.invalidate("pin", key);
      ThreadUndo.invalidate("snooze", key);
      const claim = ThreadUndo.begin("settle", key);
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.settle,
        { environmentId: thread.environmentId, input: { threadId: thread.id } },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        claim.finish();
        failures.push(failureText(result.cause, m(ACTION_FAILURES.settle)));
        return;
      }
      succeeded.push({ thread, claim, plan });
    }),
  );
  if (succeeded.length > 0) offerBulkUndo(succeeded, "Settled", sequence);
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(ACTION_FAILURE_TITLES.settle)
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not settle ${{ count }} thread`,
                other: part`Could not settle ${{ count }} threads`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeeded.length;
}

export async function unsettleThreads(inputThreads: ReadonlyArray<Thread>): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    if (!hasPermission(thread, true)) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (!configLoaded(thread)) {
      failures.push(
        m(
          msg(
            "This environment's server does not support settling yet. Update the server to use Settle.",
          ),
        ),
      );
      continue;
    }
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  let succeededCount = 0;
  await Promise.all(
    eligible.map(async (thread) => {
      ThreadUndo.invalidate("settle", threadKey(thread));
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.unsettle,
        { environmentId: thread.environmentId, input: { threadId: thread.id, reason: "user" } },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        failures.push(failureText(result.cause, m(ACTION_FAILURES.unsettle)));
        return;
      }
      succeededCount += 1;
    }),
  );
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(ACTION_FAILURE_TITLES.unsettle)
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not un-settle ${{ count }} thread`,
                other: part`Could not un-settle ${{ count }} threads`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeededCount;
}

export async function snoozeThreads(
  inputThreads: ReadonlyArray<Thread>,
  snoozedUntil: string,
): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    const key = threadKey(thread);
    if (snoozesInFlight.has(key)) continue;
    if (!hasPermission(thread, true)) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (!configLoaded(thread)) {
      failures.push(
        m(
          msg(
            "This environment's server does not support snoozing yet. Update the server to use Snooze.",
          ),
        ),
      );
      continue;
    }
    if (!canSnooze(thread, { now: nowIso })) {
      failures.push(
        thread.hasPendingApprovals || thread.pendingSubagentRequest != null
          ? m(
              msg(
                "This thread is waiting on you. Respond to the pending request before snoozing it.",
              ),
            )
          : m(msg("This thread is still starting a turn. Try again once it's running.")),
      );
      continue;
    }
    snoozesInFlight.add(key);
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  const sequence = ThreadUndo.nextSequence();
  const succeeded: {
    readonly thread: Thread;
    readonly claim: ReturnType<typeof ThreadUndo.begin>;
    readonly plan: ThreadUndo.ThreadUndoPlan;
  }[] = [];
  await Promise.all(
    eligible.map(async (thread) => {
      const key = threadKey(thread);
      const plan = ThreadUndo.planThreadUndo("snooze", thread);
      ThreadUndo.invalidate("pin", key);
      ThreadUndo.invalidate("settle", key);
      const claim = ThreadUndo.begin("snooze", key);
      try {
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.snooze,
          { environmentId: thread.environmentId, input: { threadId: thread.id, snoozedUntil } },
          { reportFailure: false },
        );
        if (result._tag === "Failure") {
          claim.finish();
          failures.push(failureText(result.cause, m(msg("The thread could not be snoozed."))));
          return;
        }
        succeeded.push({ thread, claim, plan });
      } finally {
        snoozesInFlight.delete(key);
      }
    }),
  );
  if (succeeded.length > 0) offerBulkUndo(succeeded, "Snoozed", sequence);
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(msg("Could not snooze thread"))
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not snooze ${{ count }} thread`,
                other: part`Could not snooze ${{ count }} threads`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeeded.length;
}

export async function unsnoozeThreads(inputThreads: ReadonlyArray<Thread>): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    const key = threadKey(thread);
    if (snoozesInFlight.has(key)) continue;
    if (!hasPermission(thread, true)) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (!configLoaded(thread)) {
      failures.push(
        m(
          msg(
            "This environment's server does not support snoozing yet. Update the server to wake this thread.",
          ),
        ),
      );
      continue;
    }
    snoozesInFlight.add(key);
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  let succeededCount = 0;
  await Promise.all(
    eligible.map(async (thread) => {
      const key = threadKey(thread);
      ThreadUndo.invalidate("snooze", key);
      try {
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.unsnooze,
          { environmentId: thread.environmentId, input: { threadId: thread.id, reason: "user" } },
          { reportFailure: false },
        );
        if (result._tag === "Failure") {
          failures.push(failureText(result.cause, m(msg("The thread could not be woken."))));
          return;
        }
        succeededCount += 1;
      } finally {
        snoozesInFlight.delete(key);
      }
    }),
  );
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(msg("Could not wake thread"))
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not wake ${{ count }} thread`,
                other: part`Could not wake ${{ count }} threads`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeededCount;
}

export async function pinThreads(inputThreads: ReadonlyArray<Thread>): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    if (!hasPermission(thread)) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (!configLoaded(thread)) {
      failures.push(
        m(
          msg(
            "This environment's server does not support pinning yet. Update the server to use Pin.",
          ),
        ),
      );
      continue;
    }
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  let firstKey: string | null = null;
  for (const shell of appAtomRegistry.get(environmentThreadShells.threadShellsAtom)) {
    if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
    if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
  }
  const orderKeys = new Map<string, string | undefined>();
  let cursor = firstKey;
  for (let index = eligible.length - 1; index >= 0; index -= 1) {
    const thread = eligible[index]!;
    const nextKey = pinOrderKeyBetween(null, cursor);
    if (nextKey !== null) cursor = nextKey;
    orderKeys.set(threadKey(thread), nextKey ?? undefined);
  }
  let succeededCount = 0;
  await Promise.all(
    eligible.map(async (thread) => {
      const key = threadKey(thread);
      const orderKey = orderKeys.get(key);
      for (const kind of ["pin", "settle", "snooze"]) ThreadUndo.invalidate(kind, key);
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.pin,
        {
          environmentId: thread.environmentId,
          input: { threadId: thread.id, ...(orderKey === undefined ? {} : { orderKey }) },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        failures.push(failureText(result.cause, m(msg("The thread could not be pinned."))));
        return;
      }
      succeededCount += 1;
    }),
  );
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(msg("Could not pin thread"))
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not pin ${{ count }} thread`,
                other: part`Could not pin ${{ count }} threads`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeededCount;
}

export async function unpinThreads(inputThreads: ReadonlyArray<Thread>): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    if (thread.pinnedAt == null) continue;
    if (!hasPermission(thread)) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (!configLoaded(thread)) {
      failures.push(
        m(
          msg(
            "This environment's server does not support pinning yet. Update the server to use Pin.",
          ),
        ),
      );
      continue;
    }
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  const sequence = ThreadUndo.nextSequence();
  const succeeded: {
    readonly thread: Thread;
    readonly claim: ReturnType<typeof ThreadUndo.begin>;
    readonly plan: ThreadUndo.ThreadUndoPlan;
  }[] = [];
  await Promise.all(
    eligible.map(async (thread) => {
      const key = threadKey(thread);
      const plan = ThreadUndo.planThreadUndo("unpin", thread);
      const claim = ThreadUndo.begin("pin", key);
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.unpin,
        { environmentId: thread.environmentId, input: { threadId: thread.id } },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        claim.finish();
        failures.push(failureText(result.cause, m(msg("The thread could not be unpinned."))));
        return;
      }
      succeeded.push({ thread, claim, plan });
    }),
  );
  if (succeeded.length > 0) offerBulkUndo(succeeded, "Unpinned", sequence);
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(msg("Could not unpin thread"))
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not unpin ${{ count }} thread`,
                other: part`Could not unpin ${{ count }} threads`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeeded.length;
}

export async function regenerateThreadTitles(inputThreads: ReadonlyArray<Thread>): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    const key = threadKey(thread);
    if (thread.titleRegeneration != null || titleRegenerationsInFlight.has(key)) continue;
    if (!hasPermission(thread)) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (!configLoaded(thread)) {
      failures.push(
        m(
          msg(
            "This environment's server does not support title regeneration yet. Update the server to regenerate thread titles.",
          ),
        ),
      );
      continue;
    }
    titleRegenerationsInFlight.add(key);
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  let succeededCount = 0;
  await Promise.all(
    eligible.map(async (thread) => {
      const key = threadKey(thread);
      try {
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.regenerateTitle,
          { environmentId: thread.environmentId, input: { threadId: thread.id } },
          { reportFailure: false },
        );
        if (result._tag === "Failure") {
          failures.push(
            failureText(result.cause, m(msg("The thread title could not be regenerated."))),
          );
          return;
        }
        if (result.value?.status === "failed") {
          failures.push(
            result.value.message ?? m(msg("The thread title could not be regenerated.")),
          );
          return;
        }
        succeededCount += 1;
      } finally {
        titleRegenerationsInFlight.delete(key);
      }
    }),
  );
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(msg("Could not regenerate title"))
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not regenerate ${{ count }} title`,
                other: part`Could not regenerate ${{ count }} titles`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeededCount;
}

export async function markThreadsUnread(inputThreads: ReadonlyArray<Thread>): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    if (!hasPermission(thread)) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (thread.latestRun?.completedAt == null) continue;
    if (!threadRuntimeCanArchive(thread.runtime)) {
      failures.push(m(msg("This thread is working. Interrupt it first, then try again.")));
      continue;
    }
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  let succeededCount = 0;
  await Promise.all(
    eligible.map(async (thread) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.markUnread,
        { environmentId: thread.environmentId, input: { threadId: thread.id } },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        failures.push(failureText(result.cause, m(msg("The thread could not be marked unread."))));
        return;
      }
      succeededCount += 1;
    }),
  );
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(msg("Could not mark thread unread"))
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not mark ${{ count }} thread unread`,
                other: part`Could not mark ${{ count }} threads unread`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeededCount;
}

export async function archiveThreads(inputThreads: ReadonlyArray<Thread>): Promise<number> {
  const threads = deduplicateLiveThreads(inputThreads);
  if (threads.length === 0) return 0;
  const failures: string[] = [];
  const eligible: Thread[] = [];
  for (const thread of threads) {
    if (!hasPermission(thread, "archiveOrDelete")) {
      failures.push(m(msg("This connection cannot change threads.")));
      continue;
    }
    if (
      !isDeletedSandboxEnvironment(thread.environmentId) &&
      !threadRuntimeCanArchive(thread.runtime)
    ) {
      failures.push(m(msg("This thread is working. Interrupt it first, then try again.")));
      continue;
    }
    eligible.push(thread);
  }
  if (eligible.length > 0) impactHaptic();
  let succeededCount = 0;
  await Promise.all(
    eligible.map(async (thread) => {
      const key = threadKey(thread);
      const result = isDeletedSandboxEnvironment(thread.environmentId)
        ? await runAtomCommand(
            appAtomRegistry,
            environmentShell.archiveLocalThread,
            { environmentId: thread.environmentId, threadId: thread.id },
            { reportFailure: false },
          )
        : await runAtomCommand(
            appAtomRegistry,
            threadEnvironment.archive,
            { environmentId: thread.environmentId, input: { threadId: thread.id } },
            { reportFailure: false },
          );
      if (result._tag === "Failure") {
        failures.push(failureText(result.cause, m(ACTION_FAILURES.archive)));
        return;
      }
      for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
      succeededCount += 1;
    }),
  );
  if (failures.length > 0) {
    const count = failures.length;
    alert(
      count === 1
        ? m(ACTION_FAILURE_TITLES.archive)
        : m(
            msg`${plural(
              { count },
              {
                one: part`Could not archive ${{ count }} thread`,
                other: part`Could not archive ${{ count }} threads`,
              },
            )}`,
          ),
      failures[0]!,
    );
  }
  return succeededCount;
}

let bulkDeleteInFlight = false;

export async function confirmDeleteThreads(
  inputThreads: ReadonlyArray<Thread>,
): Promise<ReadonlySet<string>> {
  if (bulkDeleteInFlight) return new Set();
  const targets = deduplicateLiveThreads(inputThreads);
  if (targets.length === 0) return new Set();
  if (!targets.every((thread) => hasPermission(thread, "archiveOrDelete"))) {
    alert(m(ACTION_FAILURE_TITLES.delete), m(msg("This connection cannot change threads.")));
    return new Set();
  }
  bulkDeleteInFlight = true;
  try {
    const count = targets.length;
    const only = count === 1 ? targets[0]! : null;
    const confirmed = await confirm({
      title:
        only !== null
          ? m(msg("Delete thread?"))
          : m(
              msg`${plural(
                { count },
                {
                  one: part`Delete ${{ count }} thread?`,
                  other: part`Delete ${{ count }} threads?`,
                },
              )}`,
            ),
      message:
        only !== null
          ? m(
              msg`“${{ title: only.title }}” will be permanently deleted, including its terminal history.`,
            )
          : m(
              msg`${plural(
                { count },
                {
                  one: part`This ${{ count }} thread will be permanently deleted, including its terminal history.`,
                  other: part`These ${{ count }} threads will be permanently deleted, including their terminal history.`,
                },
              )}`,
            ),
      confirmText: m(msg({ context: "verb, confirms deleting a thread" })`Delete`),
      destructive: true,
    });
    if (!confirmed) return new Set();
    const liveTargets = deduplicateLiveThreads(targets);
    const failures: string[] = [];
    const permitted: Thread[] = [];
    for (const thread of liveTargets) {
      if (!hasPermission(thread, "archiveOrDelete")) {
        failures.push(m(msg("This connection cannot change threads.")));
        continue;
      }
      permitted.push(thread);
    }
    if (permitted.length > 0) impactHaptic();
    const deletedKeys = new Set<string>();
    const emptyDeletedEnvironments = new Set<Thread["environmentId"]>();
    await Promise.all(
      permitted.map(async (thread) => {
        const key = threadKey(thread);
        if (isDeletedSandboxEnvironment(thread.environmentId)) {
          const localResult = await runAtomCommand(
            appAtomRegistry,
            environmentShell.deleteLocalThread,
            { environmentId: thread.environmentId, threadId: thread.id },
            { reportFailure: false },
          );
          if (localResult._tag === "Failure") {
            failures.push(failureText(localResult.cause, m(ACTION_FAILURES.delete)));
            return;
          }
          for (const deletedId of new Set([thread.id, ...localResult.value.removedThreadIds])) {
            const deletedKey = `${thread.environmentId}:${deletedId}`;
            for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, deletedKey);
            evictEnvironmentThreadCache(thread.environmentId, deletedId);
            deletedKeys.add(deletedKey);
          }
          if (localResult.value.remainingThreadCount === 0) {
            emptyDeletedEnvironments.add(thread.environmentId);
          }
          return;
        }
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.delete,
          { environmentId: thread.environmentId, input: { threadId: thread.id } },
          { reportFailure: false },
        );
        if (result._tag === "Failure") {
          failures.push(failureText(result.cause, m(ACTION_FAILURES.delete)));
          return;
        }
        for (const kind of ["settle", "snooze", "pin"]) ThreadUndo.invalidate(kind, key);
        deletedKeys.add(key);
      }),
    );
    for (const environmentId of emptyDeletedEnvironments) {
      void forgetDeletedSandboxEnvironment(environmentId);
    }
    if (failures.length > 0) {
      const failureCount = failures.length;
      alert(
        failureCount === 1
          ? m(ACTION_FAILURE_TITLES.delete)
          : m(
              msg`${plural(
                { count: failureCount },
                {
                  one: part`Could not delete ${{ count: failureCount }} thread`,
                  other: part`Could not delete ${{ count: failureCount }} threads`,
                },
              )}`,
            ),
        failures[0]!,
      );
    }
    return deletedKeys;
  } finally {
    bulkDeleteInFlight = false;
  }
}

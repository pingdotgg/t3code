import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isListedThreadLineage } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

const WORKING = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const shellKey = (shell: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id));

export function isAwaitingInput(shell: EnvironmentThreadShell) {
  return (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.source.pendingRuntimeRequest !== null
  );
}

function hasActiveRun(shell: EnvironmentThreadShell) {
  return shell.source.activityRunStatus != null || WORKING.has(shell.source.status);
}

export function isOwnRunActive(shell: EnvironmentThreadShell) {
  return isAwaitingInput(shell) || hasActiveRun(shell);
}

function isRunning(shell: EnvironmentThreadShell) {
  return hasActiveRun(shell) && !isAwaitingInput(shell) && !shell.blockedOnThreadWait;
}

export function isTvThreadWorking(shell: EnvironmentThreadShell) {
  return hasActiveRun(shell) || backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks);
}

function isActive(shell: EnvironmentThreadShell) {
  return isTvThreadWorking(shell) || isAwaitingInput(shell) || shell.pendingSubagentRequest != null;
}

export function collectTvMissionActivity(shells: readonly EnvironmentThreadShell[]) {
  const threads = shells.filter((shell) => !shell.archivedAt && !shell.deletedAt);
  const children = new Map<string, EnvironmentThreadShell[]>();
  const known = new Set(threads.map(shellKey));
  const nested = new Set<string>();
  for (const thread of threads) {
    const parentId = thread.lineage.parentThreadId;
    const parent =
      parentId !== null && thread.lineage.relationshipToParent === "subagent"
        ? scopeThreadRef(thread.environmentId, parentId)
        : thread.delegatedFrom;
    if (!parent) continue;
    const directKey = scopedThreadKey(parent);
    const rootKey = scopedThreadKey(
      scopeThreadRef(thread.environmentId, thread.lineage.rootThreadId),
    );
    // The live shell can omit an idle intermediate subagent, but still include its working child.
    const key = known.has(directKey) ? directKey : rootKey;
    const childKey = shellKey(thread);
    if (key === childKey || !known.has(key)) continue;
    const siblings = children.get(key);
    if (siblings) siblings.push(thread);
    else children.set(key, [thread]);
    nested.add(childKey);
  }

  return threads.flatMap((shell) => {
    const key = shellKey(shell);
    if (!isListedThreadLineage(shell.lineage) || nested.has(key)) return [];
    const seen = new Set([key]);
    const pending = [key];
    const activeChildren: EnvironmentThreadShell[] = [];
    const finishedChildren: EnvironmentThreadShell[] = [];
    for (const parent of pending) {
      for (const child of children.get(parent) ?? []) {
        const childKey = shellKey(child);
        if (seen.has(childKey)) continue;
        seen.add(childKey);
        pending.push(childKey);
        if (isActive(child)) activeChildren.push(child);
        else if (child.latestRun?.completedAt) finishedChildren.push(child);
      }
    }
    activeChildren.sort(
      (a, b) =>
        Number(isRunning(b)) - Number(isRunning(a)) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        shellKey(a).localeCompare(shellKey(b)),
    );
    return [
      {
        shell,
        key,
        active: isActive(shell) || activeChildren.length > 0,
        working: isTvThreadWorking(shell) || activeChildren.some(isTvThreadWorking),
        activeChildren,
        finishedChildren: finishedChildren
          .sort((a, b) =>
            (b.latestRun?.completedAt ?? "").localeCompare(a.latestRun?.completedAt ?? ""),
          )
          .slice(0, 5),
      },
    ];
  });
}

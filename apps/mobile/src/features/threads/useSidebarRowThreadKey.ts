import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import * as Atom from "effect/reactivity/Atom";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { useActiveNewTask } from "../../state/active-new-task";
import type { PendingNewTask } from "../../state/pending-new-tasks-model";
import { environmentThreadShells } from "../../state/threads";

const NULL_ROW_KEY_ATOM = Atom.make<string | null>(null);

// Deriving the resolved key inside an atom family avoids subscribing to the full shell list when
// no row is selected (phone portrait) and avoids re-rendering on shell frames that do not change
// the open thread's listed ancestor row.
const sidebarRowThreadKeyAtom = Atom.family((openThreadKey: string) =>
  Atom.make((get): string | null => {
    const openThreadRef = parseScopedThreadKey(openThreadKey);
    if (openThreadRef === null) return openThreadKey;
    const threads = get(environmentThreadShells.quietThreadShellsAtom);
    const rowRef = resolveListedAncestorThreadRef(openThreadRef, threads);
    return scopedThreadKey(rowRef.environmentId, rowRef.threadId);
  }),
);

/** An open subagent, side chat or delegated task has no row; its listed ancestor's row is selected. */
function useSidebarRowThreadKey(openThreadKey: string | null): string | null {
  return useAtomValue(
    openThreadKey === null ? NULL_ROW_KEY_ATOM : sidebarRowThreadKeyAtom(openThreadKey),
  );
}

export function useSidebarRowSelection(openThreadKey: string | null) {
  const activeNewTask = useActiveNewTask();
  const selectedThreadKey = useSidebarRowThreadKey(activeNewTask ? null : openThreadKey);
  const pendingKey = activeNewTask?.pendingKey;
  const isPendingTaskSelected = (task: PendingNewTask) =>
    task.key === pendingKey ||
    (task.kind === "pending" &&
      scopedThreadKey(task.environmentId, task.message.threadId) === selectedThreadKey);
  return { activeNewTask, selectedThreadKey, isPendingTaskSelected };
}

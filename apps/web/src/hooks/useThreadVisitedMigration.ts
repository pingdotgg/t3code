import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useUiStateStore } from "../uiStateStore";

/**
 * Hands visit times recorded locally (before servers tracked visits) to each
 * server once. Subscribed outside render: it only acts on threads it has not
 * seen, so a shell update must not re-render anything.
 */
export function startThreadVisitedMigration(registry: AtomRegistry.AtomRegistry): () => void {
  const migratedThreadKeys = new Set<string>();
  const pendingUnsubs = new Map<string, () => void>();
  const migrateRef = (ref: ScopedThreadRef) => {
    const threadKey = scopedThreadKey(ref);
    if (migratedThreadKeys.has(threadKey)) return;
    const shellAtom = environmentThreadShells.quietThreadShellAtom(ref);
    const thread = registry.get(shellAtom);
    if (thread?.lastVisitedAt === undefined) {
      if (!pendingUnsubs.has(threadKey)) {
        pendingUnsubs.set(
          threadKey,
          registry.subscribe(shellAtom, () => migrateRef(ref)),
        );
      }
      return;
    }
    pendingUnsubs.get(threadKey)?.();
    pendingUnsubs.delete(threadKey);
    migratedThreadKeys.add(threadKey);
    // An established server watermark may be deliberately older after Mark unread.
    if (thread.lastVisitedAt !== null) return;
    // Read late: the visit may have been recorded locally while the shell waited.
    const local = useUiStateStore.getState().threadLastVisitedAtById[threadKey];
    if (!local || !Number.isFinite(Date.parse(local))) return;
    void runAtomCommand(
      registry,
      threadEnvironment.visit,
      { environmentId: ref.environmentId, input: { threadId: ref.threadId, visitedAt: local } },
      { reportFailure: false },
    );
  };
  const unsubRefs = registry.subscribe(
    environmentThreadShells.threadRefsAtom,
    (refs) => refs.forEach(migrateRef),
    { immediate: true },
  );
  return () => {
    unsubRefs();
    pendingUnsubs.forEach((unsub) => unsub());
    pendingUnsubs.clear();
  };
}

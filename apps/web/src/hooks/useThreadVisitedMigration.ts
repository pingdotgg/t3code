import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useUiStateStore } from "../uiStateStore";

/**
 * Hands visit times recorded locally (before servers tracked visits) to each
 * server once. Subscribed outside render: it only acts on threads it has not
 * seen, so a shell update must not re-render anything.
 */
export function startThreadVisitedMigration(registry: AtomRegistry.AtomRegistry): () => void {
  const migratedThreadKeys = new Set<string>();
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  const migrate = (threads: ReadonlyArray<EnvironmentThreadShell>) => {
    // Shells are immutable. A row unchanged in place has already been checked; the key
    // set still handles reorders, remote environments and shells recreated on reconnect.
    const prior = previous;
    previous = threads;
    for (let index = 0; index < threads.length; index++) {
      const thread = threads[index]!;
      if (thread === prior[index]) continue;
      // An established server watermark may be deliberately older after Mark unread.
      if (thread.lastVisitedAt !== null) continue;
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (migratedThreadKeys.has(threadKey)) continue;
      migratedThreadKeys.add(threadKey);
      const local = useUiStateStore.getState().threadLastVisitedAtById[threadKey];
      if (!local) continue;
      const localMs = Date.parse(local);
      if (!Number.isFinite(localMs)) continue;
      void runAtomCommand(
        registry,
        threadEnvironment.visit,
        { environmentId: thread.environmentId, input: { threadId: thread.id, visitedAt: local } },
        { reportFailure: false },
      );
    }
  };
  return registry.subscribe(environmentThreadShells.threadShellsAtom, migrate, {
    immediate: true,
  });
}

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
  const migrate = (refs: ReadonlyArray<ScopedThreadRef>) => {
    for (const ref of refs) {
      const threadKey = scopedThreadKey(ref);
      if (migratedThreadKeys.has(threadKey)) continue;
      migratedThreadKeys.add(threadKey);
      const local = useUiStateStore.getState().threadLastVisitedAtById[threadKey];
      if (!local) continue;
      const localMs = Date.parse(local);
      if (!Number.isFinite(localMs)) continue;
      const thread = registry.get(environmentThreadShells.quietThreadShellAtom(ref));
      // An established server watermark may be deliberately older after Mark unread.
      if (!thread || thread.lastVisitedAt !== null) continue;
      void runAtomCommand(
        registry,
        threadEnvironment.visit,
        { environmentId: ref.environmentId, input: { threadId: ref.threadId, visitedAt: local } },
        { reportFailure: false },
      );
    }
  };
  return registry.subscribe(environmentThreadShells.threadRefsAtom, migrate, {
    immediate: true,
  });
}

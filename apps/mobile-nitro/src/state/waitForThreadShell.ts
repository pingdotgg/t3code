import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { appAtomRegistry } from "./registry.ts";
import { environmentThreadShells } from "./threads.ts";

/**
 * Resolves the thread's shell once it reaches this client, or null after `timeoutMs`. A thread the
 * server just created arrives on the shell stream a moment after the command returns, as
 * apps/mobile's wait-for-thread-shell waits for a pipeline run's parent thread.
 */
export function waitForThreadShell(
  ref: ScopedThreadRef,
  timeoutMs: number,
): Promise<EnvironmentThreadShell | null> {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish = (shell: EnvironmentThreadShell | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      resolve(shell);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    unsubscribe = appAtomRegistry.subscribe(
      environmentThreadShells.threadShellAtom(ref),
      (shell) => {
        if (shell !== null) finish(shell);
      },
      { immediate: true },
    );
    // `immediate` can settle before `unsubscribe` is assigned.
    if (settled) unsubscribe();
  });
}

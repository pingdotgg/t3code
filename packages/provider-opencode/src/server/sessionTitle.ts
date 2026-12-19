import type { OrchestrationV2AppThread } from "@t3tools/contracts";

/**
 * What a starting turn does about its thread's title. `native` is the session's title now and
 * `synced` the one T3 last saw there. When they differ, OpenCode renamed the session while T3 was
 * not listening, and that rename wins over a T3 title still waiting to be written.
 */
export function titleAtTurnStart(input: {
  readonly native: string | undefined;
  readonly synced: string | null | undefined;
  readonly appThread: OrchestrationV2AppThread;
}): { readonly adopt: string } | { readonly write: string } | undefined {
  const title = input.appThread.title.trim();
  const native = input.native?.trim();
  const root = input.appThread.lineage.parentThreadId === null;
  if (root && native && input.synced != null && native !== input.synced) {
    return native === title ? undefined : { adopt: native };
  }
  // A root thread's seed or generated title is left to OpenCode, which titles the session itself.
  return (input.appThread.titleRenamed === true || !root) && title !== "" && title !== native
    ? { write: title }
    : undefined;
}

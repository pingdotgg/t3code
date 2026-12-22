import { resolveThreadOrigin, type ThreadOrigin } from "@t3tools/client-runtime/thread-origin";
import type { EnvironmentId } from "@t3tools/contracts";

import { useThreadTitle } from "../../state/threadTitles";

type OriginSource = Parameters<typeof resolveThreadOrigin>[0];

/**
 * Where `thread` came from, and the title of the thread it came from. Apart from the chat view so
 * the compiler caches the origin: a new object each render would re-render the whole timeline.
 */
export function useThreadOrigin(
  thread: Omit<OriginSource, "launchedFrom"> | null | undefined,
  launchedFrom: OriginSource["launchedFrom"],
  environmentId: EnvironmentId,
) {
  let origin: ThreadOrigin | null = null;
  if (thread) {
    origin = resolveThreadOrigin(
      {
        lineage: thread.lineage,
        forkedFrom: thread.forkedFrom,
        delegatedFrom: thread.delegatedFrom,
        workflowRun: thread.workflowRun,
        launchedFrom,
      },
      environmentId,
    );
  }
  const originRef = origin === null || origin.kind === "workflow" ? null : origin.ref;
  return { origin, originRef, originTitle: useThreadTitle(originRef, environmentId) };
}

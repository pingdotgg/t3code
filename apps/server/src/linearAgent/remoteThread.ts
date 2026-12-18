/** Reads a linked environment's thread snapshot the way the local host reads its own thread. */
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import type { HostThreadSnapshot } from "../issueAgent/IssueAgentHost.ts";

/** Only web links reach Linear: the other machine's thread is not this machine's to vouch for. */
const isWebUrl = (url: string) =>
  URL.canParse(url) && ["https:", "http:"].includes(new URL(url).protocol);

/**
 * The snapshot keeps every run but only the latest turn items: items missing from it are never
 * seen, so they count as mirrored already. The thread is always linked: the machine it runs on
 * has no Linear credentials, so nothing there can unlink it, and the session ends only here.
 */
export const snapshotToHostThread = (
  projection: OrchestrationV2ThreadProjection,
  itemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]>,
  itemsFor?: (run: OrchestrationV2Run) => boolean,
): HostThreadSnapshot => {
  const wanted = new Set(
    (itemsFor === undefined ? projection.runs : projection.runs.filter(itemsFor)).map(
      (run) => run.id,
    ),
  );
  const types: ReadonlySet<string> = new Set(itemTypes);
  return {
    projectId: projection.thread.projectId,
    runs: projection.runs,
    items: projection.turnItems
      .filter((item) => types.has(item.type) && item.runId !== null && wanted.has(item.runId))
      .toSorted((a, b) => a.ordinal - b.ordinal),
    requests: projection.runtimeRequests,
    pullRequestUrls: (projection.thread.pullRequests ?? [])
      .map((link) => link.url)
      .filter(isWebUrl),
    issueLinked: true,
  };
};

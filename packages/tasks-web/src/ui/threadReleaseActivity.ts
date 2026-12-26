import { useSyncExternalStore } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReleaseJob } from "@t3tools/tasks-contracts/v1";

import { readEnvironmentReleases, subscribeReleaseFeed } from "./useCueReleases.ts";

function readRunningRelease(environmentId: EnvironmentId, threadId: ThreadId): ReleaseJob | null {
  const jobs = readEnvironmentReleases(environmentId);
  return jobs.find((job) => job.threadId === threadId && job.status === "running") ?? null;
}

/** The thread's Merge or Deploy job while it runs; null otherwise. */
export function useThreadRunningRelease(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReleaseJob | null {
  return useSyncExternalStore(
    (listener) => subscribeReleaseFeed(environmentId, listener),
    () => readRunningRelease(environmentId, threadId),
    () => null,
  );
}

import { useCallback, useSyncExternalStore } from "react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReleaseJob, ReleaseJobKind, ReleaseTrigger } from "@t3tools/tasks-contracts/v1";

import {
  readTasksWebAccess,
  readTasksWebClient,
  subscribeTasksWebAccess,
  useTasksWebAccess,
} from "../environmentApi.ts";

const EMPTY_RELEASES: ReadonlyArray<ReleaseJob> = [];

interface ReleaseFeed {
  jobs: ReadonlyArray<ReleaseJob>;
  hasData: boolean;
  readonly listeners: Set<() => void>;
  stopStream: (() => void) | null;
  stopAccess: () => void;
}

const feeds = new Map<EnvironmentId, ReleaseFeed>();

export function upsertReleaseJobInList(
  jobs: ReadonlyArray<ReleaseJob>,
  job: ReleaseJob,
): ReadonlyArray<ReleaseJob> {
  const index = jobs.findIndex((existing) => existing.id === job.id);
  if (index === -1) return [job, ...jobs];
  const next = jobs.slice();
  next[index] = job;
  return next;
}

function notifyFeed(feed: ReleaseFeed): void {
  for (const listener of feed.listeners) listener();
}

function upsertLocalReleaseJob(environmentId: EnvironmentId, job: ReleaseJob): void {
  const feed = feeds.get(environmentId);
  if (!feed) return;
  feed.hasData = true;
  feed.jobs = upsertReleaseJobInList(feed.jobs, job);
  notifyFeed(feed);
}

function removeLocalReleaseJob(environmentId: EnvironmentId, id: string): void {
  const feed = feeds.get(environmentId);
  if (!feed) return;
  const next = feed.jobs.filter((job) => job.id !== id);
  if (next.length === feed.jobs.length) return;
  feed.hasData = true;
  feed.jobs = next;
  notifyFeed(feed);
}

function startStream(environmentId: EnvironmentId, feed: ReleaseFeed): void {
  if (feed.stopStream !== null || !readTasksWebAccess(environmentId).canReadAgents) return;
  const client = readTasksWebClient(environmentId);
  let active = true;
  const publish = (jobs: ReadonlyArray<ReleaseJob>) => {
    if (!active) return;
    feed.hasData = true;
    feed.jobs = jobs;
    notifyFeed(feed);
  };
  void client.releases.listReleases({}).then(
    (jobs) => {
      if (!feed.hasData) publish(jobs);
    },
    () => {},
  );
  const unsubscribe = client.releases.subscribeReleases(
    (jobs) => publish(jobs),
    () => {},
  );
  feed.stopStream = () => {
    active = false;
    unsubscribe();
  };
}

/** One shared release feed per environment across the sidebar, queue, and coordinators. */
export function subscribeReleaseFeed(
  environmentId: EnvironmentId,
  listener: () => void,
): () => void {
  let feed = feeds.get(environmentId);
  if (feed === undefined) {
    const created: ReleaseFeed = {
      jobs: EMPTY_RELEASES,
      hasData: false,
      listeners: new Set(),
      stopStream: null,
      stopAccess: () => {},
    };
    created.stopAccess = subscribeTasksWebAccess(() => startStream(environmentId, created));
    feeds.set(environmentId, created);
    startStream(environmentId, created);
    feed = created;
  }
  const current = feed;
  current.listeners.add(listener);
  return () => {
    current.listeners.delete(listener);
    // Deferred so a consumer that resubscribes in the same render keeps the stream open.
    setTimeout(() => {
      if (current.listeners.size > 0 || feeds.get(environmentId) !== current) return;
      current.stopStream?.();
      current.stopAccess();
      feeds.delete(environmentId);
    }, 0);
  };
}

export function readEnvironmentReleases(environmentId: EnvironmentId): ReadonlyArray<ReleaseJob> {
  return feeds.get(environmentId)?.jobs ?? EMPTY_RELEASES;
}

/** Starts an independent background Merge or Deploy job outside the active thread. */
export async function startThreadRelease(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  kind: ReleaseJobKind,
  trigger: ReleaseTrigger = "manual",
): Promise<ReleaseJob> {
  const job = await readTasksWebClient(environmentId).releases.startRelease({
    kind,
    threadId,
    trigger,
  });
  upsertLocalReleaseJob(environmentId, job);
  return job;
}

/** Live stream of background Merge and Deploy release jobs for an environment. */
export function useCueReleases(environmentId: EnvironmentId) {
  const access = useTasksWebAccess(environmentId);
  const subscribe = useCallback(
    (listener: () => void) => subscribeReleaseFeed(environmentId, listener),
    [environmentId],
  );
  const getSnapshot = useCallback(() => readEnvironmentReleases(environmentId), [environmentId]);
  const releases = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_RELEASES);

  const dismiss = useCallback(
    async (id: string) => {
      removeLocalReleaseJob(environmentId, id);
      try {
        await readTasksWebClient(environmentId).releases.dismissRelease({ id });
      } catch {
        // Next stream snapshot reconciles.
      }
    },
    [environmentId],
  );

  return {
    releases: access.canReadAgents ? releases : EMPTY_RELEASES,
    dismiss,
  };
}

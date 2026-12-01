import type { ClusterHost } from "./clusterModel.ts";

/**
 * A copy is dropped this long after its thread left its owner's list (settled, archived, deleted)
 * while the owner was answering. Until then it still answers for a host that goes down right after.
 */
export const COPY_KEEP_AFTER_GONE_MS = 3 * 24 * 3_600_000;
/** A copy of a host the registry no longer lists at all is dropped once it is this old. */
export const COPY_KEEP_UNLISTED_MS = 30 * 24 * 3_600_000;

export interface CopyKey {
  readonly environmentId: string;
  readonly threadId: string;
}

export const copyKey = (key: CopyKey) => `${key.environmentId}/${key.threadId}`;

/** What this host knows about a copy it holds, without its content. */
export interface CopyState extends CopyKey {
  /** The owner's `updatedAt` for the thread when the copy was taken. */
  readonly sourceUpdatedAt: string;
  /** When the copy last heard from the owner. */
  readonly copiedAt: number;
  /** When the owner, answering, stopped listing the thread; null while it lists it. */
  readonly goneAt: number | null;
}

export interface CopyTarget extends CopyKey {
  readonly label: string;
  readonly updatedAt: string;
}

export interface CopyPlan {
  /** Working threads to follow live, as their owner's own clients do. */
  readonly follow: ReadonlyArray<CopyTarget>;
  /** Followed threads to let go: no longer working, or their owner went silent. */
  readonly unfollow: ReadonlyArray<string>;
  /** Idle threads whose copy is missing or older than the owner's thread. */
  readonly fetch: ReadonlyArray<CopyTarget>;
  readonly markGone: ReadonlyArray<string>;
  readonly markBack: ReadonlyArray<string>;
  readonly remove: ReadonlyArray<string>;
}

/**
 * One round of keeping copies of the open threads of the hosts this one is linked to. The
 * registry's reports name each host's open threads, working first; only hosts the registry calls
 * alive are read, and only an alive host's list can say a thread is gone.
 */
export function planCopies(input: {
  readonly hosts: ReadonlyArray<ClusterHost>;
  readonly selfEnvironmentId: string;
  readonly linked: ReadonlySet<string>;
  readonly copies: ReadonlyArray<CopyState>;
  readonly following: ReadonlySet<string>;
  readonly now: number;
}): CopyPlan {
  const copies = new Map(input.copies.map((copy) => [copyKey(copy), copy]));
  const follow: Array<CopyTarget> = [];
  const fetch: Array<CopyTarget> = [];
  const keepFollowing = new Set<string>();
  const markGone: Array<string> = [];
  const markBack: Array<string> = [];
  const remove: Array<string> = [];
  const listedHosts = new Set<string>();
  const aliveListed = new Map<string, Set<string>>();

  for (const host of input.hosts) {
    const environmentId = host.report.environmentId;
    if (environmentId === input.selfEnvironmentId) continue;
    listedHosts.add(environmentId);
    if (!host.alive || !input.linked.has(environmentId)) continue;
    const listed = new Set<string>();
    aliveListed.set(environmentId, listed);
    for (const thread of host.report.threads) {
      const target: CopyTarget = {
        environmentId,
        threadId: thread.threadId,
        label: host.report.label,
        updatedAt: thread.updatedAt,
      };
      const key = copyKey(target);
      listed.add(key);
      if (thread.working) {
        keepFollowing.add(key);
        if (!input.following.has(key)) follow.push(target);
        continue;
      }
      if (input.following.has(key)) continue;
      if (copies.get(key)?.sourceUpdatedAt !== thread.updatedAt) fetch.push(target);
    }
  }

  for (const [key, copy] of copies) {
    const listed = aliveListed.get(copy.environmentId);
    if (listed !== undefined) {
      if (listed.has(key)) {
        if (copy.goneAt !== null) markBack.push(key);
      } else if (copy.goneAt === null) {
        markGone.push(key);
      }
    }
    const gone = copy.goneAt !== null && input.now - copy.goneAt > COPY_KEEP_AFTER_GONE_MS;
    const unlisted =
      !listedHosts.has(copy.environmentId) && input.now - copy.copiedAt > COPY_KEEP_UNLISTED_MS;
    if (gone || unlisted) remove.push(key);
  }

  return {
    follow,
    unfollow: [...input.following].filter((key) => !keepFollowing.has(key)),
    fetch,
    markGone,
    markBack,
    remove,
  };
}

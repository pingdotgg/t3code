import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";

import type { DraftId } from "../../composerDraftStore";
import type { ThreadRouteTarget } from "../../threadRoutes";

const MAX_WARM_THREADS = 4;

export interface WarmThreadCacheEntry {
  /** Stable React key for <Activity>, preserved across draft -> server promotion. */
  readonly instanceKey: string;
  readonly targetKey: string;
  readonly target: ThreadRouteTarget;
  /** Draft id this entry came from, preserving ChatView's key after promotion. */
  readonly promotedDraftId?: DraftId | undefined;
  readonly lastUsedSeq: number;
  readonly seenInLiveShell: boolean;
}

export interface WarmThreadCacheState {
  readonly entries: ReadonlyArray<WarmThreadCacheEntry>;
  readonly seq: number;
}

export const EMPTY_WARM_THREAD_CACHE: WarmThreadCacheState = {
  entries: [],
  seq: 0,
};

interface WarmThreadReconcileInput {
  readonly activeTarget: ThreadRouteTarget | null;
  readonly maxEntries?: number;
  readonly isInLiveServerShell: (ref: ScopedThreadRef) => boolean;
  readonly hiddenThreadKeys: ReadonlySet<string>;
  readonly draftExists: (draftId: DraftId) => boolean;
  readonly promotedDraftRedirect: (draftId: DraftId) => ScopedThreadRef | null;
  readonly draftIdForServerRef: (ref: ScopedThreadRef) => DraftId | null;
  readonly isServerThreadInvalid: (ref: ScopedThreadRef, seenInLiveShell: boolean) => boolean;
}

export function warmThreadTargetKey(target: ThreadRouteTarget): string {
  return target.kind === "server"
    ? `server:${scopedThreadKey(target.threadRef)}`
    : `draft:${target.draftId}`;
}

export function reconcileWarmThreadCache(
  state: WarmThreadCacheState,
  input: WarmThreadReconcileInput,
): WarmThreadCacheState {
  const maxEntries = input.maxEntries ?? MAX_WARM_THREADS;
  const activeTarget = input.activeTarget;
  const activeTargetKey = activeTarget ? warmThreadTargetKey(activeTarget) : null;
  const activeServerDraftId =
    activeTarget?.kind === "server" ? input.draftIdForServerRef(activeTarget.threadRef) : null;
  const nextEntries: WarmThreadCacheEntry[] = [];
  let seq = state.seq;

  for (const entry of state.entries) {
    if (entry.target.kind === "draft") {
      // Defer promotion while the draft route is active so ThreadRouteView can render <Navigate>
      // and reconciliation does not re-append the draft on every render.
      if (entry.targetKey === activeTargetKey) {
        nextEntries.push(entry);
        continue;
      }
      const redirect = input.promotedDraftRedirect(entry.target.draftId);
      if (redirect !== null) {
        const promotedTarget: ThreadRouteTarget = { kind: "server", threadRef: redirect };
        const promotedKey = warmThreadTargetKey(promotedTarget);
        // Drop a temporary revisited-draft redirect slot when the promoted server entry is already warm.
        if (state.entries.some((other) => other !== entry && other.targetKey === promotedKey)) {
          continue;
        }
        const inLive = input.isInLiveServerShell(redirect);
        if (
          promotedKey !== activeTargetKey &&
          (input.hiddenThreadKeys.has(threadKey(redirect)) ||
            input.isServerThreadInvalid(redirect, inLive))
        ) {
          continue;
        }
        nextEntries.push({
          instanceKey: entry.instanceKey,
          targetKey: promotedKey,
          target: promotedTarget,
          promotedDraftId: entry.target.draftId,
          lastUsedSeq: entry.lastUsedSeq,
          seenInLiveShell: inLive,
        });
        continue;
      }
      // Evict inactive drafts; they have no timeline to keep warm and would leave hidden draft DOM behind.
      if (entry.target.draftId !== activeServerDraftId) {
        continue;
      }
      if (!input.draftExists(entry.target.draftId)) {
        continue;
      }
      nextEntries.push(entry);
      continue;
    }

    const nextSeenInLive =
      entry.seenInLiveShell || input.isInLiveServerShell(entry.target.threadRef);
    if (
      entry.targetKey !== activeTargetKey &&
      (input.hiddenThreadKeys.has(threadKey(entry.target.threadRef)) ||
        input.isServerThreadInvalid(entry.target.threadRef, nextSeenInLive))
    ) {
      continue;
    }
    nextEntries.push(
      nextSeenInLive === entry.seenInLiveShell
        ? entry
        : { ...entry, seenInLiveShell: nextSeenInLive },
    );
  }

  // Deduplicate if a draft promoted onto a server thread already in the cache.
  const deduped: WarmThreadCacheEntry[] = [];
  const indexByTargetKey = new Map<string, number>();
  for (const entry of nextEntries) {
    const existingIndex = indexByTargetKey.get(entry.targetKey);
    if (existingIndex === undefined) {
      indexByTargetKey.set(entry.targetKey, deduped.length);
      deduped.push(entry);
      continue;
    }
    const existing = deduped[existingIndex]!;
    if (entry.lastUsedSeq >= existing.lastUsedSeq) {
      deduped[existingIndex] = {
        ...entry,
        seenInLiveShell: entry.seenInLiveShell || existing.seenInLiveShell,
      };
    } else if (entry.seenInLiveShell && !existing.seenInLiveShell) {
      deduped[existingIndex] = {
        ...existing,
        seenInLiveShell: true,
      };
    }
  }

  if (activeTarget !== null && activeTargetKey !== null) {
    let activeIndex = deduped.findIndex((entry) => entry.targetKey === activeTargetKey);
    if (activeIndex === -1 && activeServerDraftId !== null) {
      const draftKey = `draft:${activeServerDraftId}`;
      activeIndex = deduped.findIndex((entry) => entry.targetKey === draftKey);
    }

    const activeSeenInLive =
      activeTarget.kind === "server" ? input.isInLiveServerShell(activeTarget.threadRef) : false;

    if (activeIndex >= 0) {
      const current = deduped[activeIndex]!;
      const promotedDraftId =
        current.promotedDraftId ??
        (current.target.kind === "draft" && activeTarget.kind === "server"
          ? current.target.draftId
          : undefined);
      const alreadyMostRecent =
        current.lastUsedSeq === seq && current.targetKey === activeTargetKey;
      const nextSeenInLive = current.seenInLiveShell || activeSeenInLive;
      if (
        !alreadyMostRecent ||
        nextSeenInLive !== current.seenInLiveShell ||
        promotedDraftId !== current.promotedDraftId
      ) {
        if (!alreadyMostRecent) seq += 1;
        deduped[activeIndex] = {
          instanceKey: current.instanceKey,
          targetKey: activeTargetKey,
          target: activeTarget,
          ...(promotedDraftId !== undefined ? { promotedDraftId } : {}),
          lastUsedSeq: alreadyMostRecent ? current.lastUsedSeq : seq,
          seenInLiveShell: nextSeenInLive,
        };
      }
    } else {
      seq += 1;
      const usedInstanceKeys = new Set(deduped.map((entry) => entry.instanceKey));
      let instanceKey = activeTargetKey;
      if (usedInstanceKeys.has(instanceKey)) {
        instanceKey = `${activeTargetKey}#${seq}`;
        while (usedInstanceKeys.has(instanceKey)) {
          seq += 1;
          instanceKey = `${activeTargetKey}#${seq}`;
        }
      }
      deduped.push({
        instanceKey,
        targetKey: activeTargetKey,
        target: activeTarget,
        lastUsedSeq: seq,
        seenInLiveShell: activeSeenInLive,
      });
    }
  }

  // Evict least-recently-used inactive entries without reordering surviving DOM siblings.
  while (deduped.length > maxEntries) {
    let evictIndex = -1;
    let lowestSeq = Number.POSITIVE_INFINITY;
    for (let index = 0; index < deduped.length; index += 1) {
      const entry = deduped[index]!;
      if (entry.targetKey === activeTargetKey) continue;
      if (entry.lastUsedSeq < lowestSeq) {
        lowestSeq = entry.lastUsedSeq;
        evictIndex = index;
      }
    }
    if (evictIndex === -1) break;
    deduped.splice(evictIndex, 1);
  }

  if (
    seq === state.seq &&
    deduped.length === state.entries.length &&
    deduped.every((entry, index) => entry === state.entries[index])
  ) {
    return state;
  }

  return { entries: deduped, seq };
}

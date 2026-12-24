import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { filterSearchableThreads } from "./threadSearch.ts";

const MIN_CHAT_WIDTH = 440;
const MAX_CHATS = 4;

export const splitThreadsAtom = Atom.make<readonly ScopedThreadRef[]>([]).pipe(Atom.keepAlive);

export interface ThreadSplit {
  readonly capacity: number;
  readonly threads: readonly ScopedThreadRef[];
}

export function splitCapacity(width: number) {
  return Math.max(1, Math.min(MAX_CHATS, Math.floor(width / MIN_CHAT_WIDTH)));
}

// The current route owns the first pane. Switching to another member promotes it,
// while opening an unrelated thread leaves the group intact for the return trip.
export function splitLayout(split: ThreadSplit, main: ScopedThreadRef) {
  const key = scopedThreadKey(main);
  const peers = split.threads.some((ref) => scopedThreadKey(ref) === key)
    ? split.threads.filter((ref) => scopedThreadKey(ref) !== key)
    : [];
  return {
    peers,
    visible: peers.slice(0, split.capacity - 1),
    canAdd: peers.length + 1 < split.capacity,
  };
}

export function splitCandidates(
  threads: readonly EnvironmentThreadShell[],
  connected: readonly EnvironmentId[],
  excluded: readonly ScopedThreadRef[],
) {
  const omit = new Set(excluded.map(scopedThreadKey));
  return filterSearchableThreads(threads).filter(
    (thread) =>
      connected.includes(thread.environmentId) &&
      !omit.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
}

export function canSplitWith(split: ThreadSplit, main: ScopedThreadRef, other: ScopedThreadRef) {
  const { peers, canAdd } = splitLayout(split, main);
  const key = scopedThreadKey(other);
  return (
    canAdd && scopedThreadKey(main) !== key && !peers.some((ref) => scopedThreadKey(ref) === key)
  );
}

export function addSplit(split: ThreadSplit, main: ScopedThreadRef, other: ScopedThreadRef) {
  return canSplitWith(split, main, other)
    ? [main, ...splitLayout(split, main).peers, other]
    : split.threads;
}

export function removeSplit(threads: readonly ScopedThreadRef[], ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  const remaining = threads.filter((item) => scopedThreadKey(item) !== key);
  return remaining.length > 1 ? remaining : [];
}

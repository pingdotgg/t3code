import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

const MIN_CHAT_WIDTH = 440;
const MAX_CHATS = 4;

export function splitCapacity(width: number) {
  return Math.max(1, Math.min(MAX_CHATS, Math.floor(width / MIN_CHAT_WIDTH)));
}

interface ThreadSplit {
  readonly capacity: number;
  readonly threads: readonly ScopedThreadRef[];
}

// The route always owns the first column. Visiting another member promotes it without
// changing the group, and visiting a thread outside the group shows it on its own.
export const useThreadSplit = create<ThreadSplit>(() => ({ capacity: 1, threads: [] }));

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

export function canSplitWith(split: ThreadSplit, main: ScopedThreadRef, other: ScopedThreadRef) {
  const { peers, canAdd } = splitLayout(split, main);
  const key = scopedThreadKey(other);
  return (
    canAdd && scopedThreadKey(main) !== key && !peers.some((ref) => scopedThreadKey(ref) === key)
  );
}

export function splitWith(main: ScopedThreadRef, other: ScopedThreadRef) {
  useThreadSplit.setState((split) =>
    canSplitWith(split, main, other)
      ? { threads: [main, ...splitLayout(split, main).peers, other] }
      : split,
  );
}

export function closeSplit(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  useThreadSplit.setState(({ threads }) => {
    const remaining = threads.filter((item) => scopedThreadKey(item) !== key);
    return { threads: remaining.length > 1 ? remaining : [] };
  });
}

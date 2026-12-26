import { useAtomValue } from "@effect/atom-react";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import {
  addSplit,
  canSplitWith,
  preferStackedAtom,
  removeSplit,
  splitCapacity,
  splitLayout,
  splitThreadsAtom,
} from "@t3tools/client-runtime/state/thread-split";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./rpc/atomRegistry";
import { readThreadShell } from "./state/entities";
import { readEnvironment } from "./state/environments";
import { isThreadPoppedOut } from "./threadPopoutStore";

export const splitCapacityAtom = Atom.make(splitCapacity(0, 0)).pipe(Atom.keepAlive);
const threadSplitAtom = Atom.make((get) => ({
  capacity: get(splitCapacityAtom),
  preferStacked: get(preferStackedAtom),
  threads: get(splitThreadsAtom),
}));

export function useThreadSplit() {
  return useAtomValue(threadSplitAtom);
}

export function setStacked(stacked: boolean) {
  appAtomRegistry.set(preferStackedAtom, stacked);
}

export function splitCandidate(other: ScopedThreadRef, fallback = false) {
  const shell = readThreadShell(other);
  return shell === null
    ? fallback
    : shell.deletedAt == null && filterSearchableThreads([shell]).length > 0;
}

export function canOpenSplit(main: ScopedThreadRef, other: ScopedThreadRef, fromSearch = false) {
  return (
    canSplitWith(appAtomRegistry.get(threadSplitAtom), main, other) &&
    splitCandidate(other, fromSearch) &&
    readEnvironment(other.environmentId)?.connection.phase === "connected" &&
    !isThreadPoppedOut(main) &&
    !isThreadPoppedOut(other)
  );
}

export function splitDropLayout(main: ScopedThreadRef, target: HTMLElement, y: number) {
  const { stacked, canSwitch, peers } = splitLayout(appAtomRegistry.get(threadSplitAtom), main);
  if (!canSwitch || peers.length) return { stacked, canSwitch: false };
  const { top, height } = target.getBoundingClientRect();
  return { stacked: y > top + (height * 2) / 3, canSwitch: true };
}

export function splitWith(main: ScopedThreadRef, other: ScopedThreadRef) {
  appAtomRegistry.set(
    splitThreadsAtom,
    addSplit(appAtomRegistry.get(threadSplitAtom), main, other),
  );
}

export function closeSplit(ref: ScopedThreadRef) {
  appAtomRegistry.update(splitThreadsAtom, (threads) => removeSplit(threads, ref));
}

export function exitSplit() {
  appAtomRegistry.set(splitThreadsAtom, []);
}

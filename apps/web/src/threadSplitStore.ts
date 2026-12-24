import { useAtomValue } from "@effect/atom-react";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import {
  addSplit,
  canSplitWith,
  removeSplit,
  splitThreadsAtom,
} from "@t3tools/client-runtime/state/thread-split";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./rpc/atomRegistry";
import { readThreadShell } from "./state/entities";
import { readEnvironment } from "./state/environments";
import { isThreadPoppedOut } from "./threadPopoutStore";

export const splitCapacityAtom = Atom.make(1).pipe(Atom.keepAlive);
const threadSplitAtom = Atom.make((get) => ({
  capacity: get(splitCapacityAtom),
  threads: get(splitThreadsAtom),
}));

export function useThreadSplit() {
  return useAtomValue(threadSplitAtom);
}

export function canOpenSplit(main: ScopedThreadRef, other: ScopedThreadRef) {
  if (!canSplitWith(appAtomRegistry.get(threadSplitAtom), main, other)) return false;
  const shell = readThreadShell(other);
  return (
    shell !== null &&
    shell.deletedAt == null &&
    filterSearchableThreads([shell]).length > 0 &&
    readEnvironment(other.environmentId)?.connection.phase === "connected" &&
    !isThreadPoppedOut(main) &&
    !isThreadPoppedOut(other)
  );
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

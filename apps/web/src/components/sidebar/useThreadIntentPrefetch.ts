import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { create } from "zustand";
import { useEffect, useRef } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isLoopbackHostname } from "~/environments/primary/target";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadStateAtom } from "~/state/threads";
import { keepRecentChats } from "~/threadSwitch";

export const useThreadIntent = create<{
  hover: { ref: ScopedThreadRef; startedAt: number } | null;
}>(() => ({ hover: null }));

function intentDelay(ref: ScopedThreadRef) {
  const target = appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.get(ref.environmentId)?.target;
  const local =
    target &&
    (isDesktopLocalConnectionTarget(target) ||
      (target._tag === "PrimaryConnectionTarget" &&
        (window.desktopBridge || isLoopbackHostname(location.hostname))));
  return local ? 150 : 50;
}
// A tap leaves the row before its click opens the thread, so the hold outlives the pointer.
const RELEASE_DELAY_MS = 1_000;

/**
 * Loads a thread's detail once the pointer rests on its row, or at pointerdown, so the click
 * renders the timeline in its first frame instead of an empty one. The opened thread holds its own
 * subscription, so the row lets go soon after the pointer leaves.
 */
export function useThreadIntentPrefetch(threadRef: ScopedThreadRef) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const release = useRef<(() => void) | null>(null);
  const stop = () => {
    clearTimeout(timer.current);
    release.current?.();
    release.current = null;
  };
  const start = (prepare: boolean) => {
    clearTimeout(timer.current);
    if (release.current !== null) return;
    const atom = environmentThreadStateAtom(threadRef.environmentId, threadRef.threadId);
    if (!prepare || !keepRecentChats) {
      release.current = appAtomRegistry.mount(atom);
      return;
    }
    let ready = false;
    const unsubscribe = appAtomRegistry.subscribe(
      atom,
      (result) => {
        // A cached projection can still be several rows behind an active run.
        if (ready || !AsyncResult.isSuccess(result) || result.value.status !== "live") return;
        ready = true;
        useThreadIntent.setState({ hover: { ref: threadRef, startedAt: performance.now() } });
      },
      { immediate: true },
    );
    release.current = () => {
      unsubscribe();
      if (useThreadIntent.getState().hover?.ref === threadRef)
        useThreadIntent.setState({ hover: null });
    };
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases a held thread subscription when the row unmounts
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      release.current?.();
      release.current = null;
    },
    [],
  );
  return {
    onPointerEnter: (event: React.PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => start(true), intentDelay(threadRef));
    },
    onPointerLeave: (event: React.PointerEvent) => {
      if (keepRecentChats && event.pointerType === "mouse") return stop();
      clearTimeout(timer.current);
      if (release.current !== null) timer.current = setTimeout(stop, RELEASE_DELAY_MS);
    },
    onPointerDown: () => start(false),
  };
}

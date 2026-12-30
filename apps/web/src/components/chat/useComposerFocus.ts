import { useEffect } from "react";
import { takeUpdateCursor, trackUpdateThread } from "../../desktopUpdateView";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { isModelPickerOpen } from "../../modelPickerVisibility";

// Kept out of ChatView: a compiler-memoized closure there pins its render's scope, which pins the
// previous render's, so every thread copy ChatView showed stayed alive until it unmounted.
export function useComposerFocus(composerRef: ComposerHandleRef, mainThreadKey: string | null) {
  const view = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the desktop updater reads the main composer only when installing
  useEffect(
    () => (mainThreadKey ? trackUpdateThread(mainThreadKey, composerRef) : undefined),
    [mainThreadKey, composerRef],
  );
  const focusComposer = useStableCallback(() => {
    if (!composerRef.current) return;
    const cursor = mainThreadKey ? takeUpdateCursor(mainThreadKey) : undefined;
    if (cursor !== undefined) composerRef.current.focusAt(cursor);
    else composerRef.current.focusAtEnd();
  });
  const restoreComposerFocus = useStableCallback(() => {
    composerRef.current?.focusWhereLeft();
  });
  const scheduleComposerFocus = useStableCallback(() => {
    view.requestAnimationFrame(() => {
      // The model picker stays open through its own changes, so it keeps focus.
      if (!isModelPickerOpen(view.document)) focusComposer();
    });
  });
  return { focusComposer, restoreComposerFocus, scheduleComposerFocus };
}

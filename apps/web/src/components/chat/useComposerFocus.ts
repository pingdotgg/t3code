import type { RefObject } from "react";

import type { ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { isModelPickerOpen } from "../../modelPickerVisibility";

// Kept out of ChatView: a compiler-memoized closure there pins its render's scope, which pins the
// previous render's, so every thread copy ChatView showed stayed alive until it unmounted.
export function useComposerFocus(composerRef: ComposerHandleRef, focusedRef?: RefObject<boolean>) {
  const view = useOwnerWindow();
  const focusComposer = useStableCallback(() => {
    // An unfocused pane never pulls DOM focus away from the focused one.
    if (focusedRef && !focusedRef.current) return;
    composerRef.current?.focusAtEnd();
  });
  const scheduleComposerFocus = useStableCallback(() => {
    view.requestAnimationFrame(() => {
      // The model picker stays open through its own changes, so it keeps focus.
      if (!isModelPickerOpen(view.document)) focusComposer();
    });
  });
  return { focusComposer, scheduleComposerFocus };
}

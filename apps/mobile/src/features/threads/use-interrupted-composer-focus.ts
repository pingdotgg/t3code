import { useNavigation } from "@react-navigation/native";
import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import { AppState, Platform } from "react-native";

import type { ComposerEditorHandle } from "../../components/ComposerEditor";
import type { NavigationWithFinishTransitioning } from "./use-thread-settings-sheet-presentation";

export function useInterruptedComposerFocus(input: {
  readonly draftKey: string;
  readonly hidden: boolean;
  readonly editorRef: RefObject<Pick<ComposerEditorHandle, "focus"> | null>;
  readonly onBlur: () => void;
}) {
  const navigation = useNavigation();
  const focusOwner = useRef<string | null>(null);
  const interrupted = useRef<string | null>(null);
  const pendingBlur = useRef<number | null>(null);

  const cancelPendingBlur = () => {
    if (pendingBlur.current !== null) cancelAnimationFrame(pendingBlur.current);
    pendingBlur.current = null;
  };

  const releaseFocus = () => {
    focusOwner.current = null;
    interrupted.current = null;
    input.onBlur();
  };

  const restoreFocus = useEffectEvent(() => {
    const owner = interrupted.current;
    if (owner === null || AppState.currentState !== "active" || !navigation.isFocused()) return;
    if (owner !== input.draftKey || input.hidden || input.editorRef.current === null) {
      releaseFocus();
    } else {
      input.editorRef.current.focus();
    }
  });

  const onBackground = useEffectEvent(() => {
    if (interrupted.current !== null || pendingBlur.current !== null) {
      cancelPendingBlur();
      releaseFocus();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resumes a focused editor after UIKit gives the chat its window back
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let restoreFrame: number | null = null;
    const scheduleRestore = () => {
      if (restoreFrame !== null) cancelAnimationFrame(restoreFrame);
      restoreFrame = requestAnimationFrame(() => {
        restoreFrame = null;
        restoreFocus();
      });
    };
    const app = AppState.addEventListener("change", (state) => {
      if (state === "inactive" && pendingBlur.current !== null) {
        interrupted.current = focusOwner.current;
      }
      if (state === "active") scheduleRestore();
      if (state === "background") onBackground();
    });
    // Gesture dismissal can finish in UIKit before the router focuses this chat.
    const unsubscribeFocus = navigation.addListener("focus", scheduleRestore);
    const unsubscribe = (navigation as unknown as NavigationWithFinishTransitioning).addListener(
      "finishTransitioning",
      scheduleRestore,
    );
    return () => {
      if (pendingBlur.current !== null) cancelAnimationFrame(pendingBlur.current);
      pendingBlur.current = null;
      if (restoreFrame !== null) cancelAnimationFrame(restoreFrame);
      app.remove();
      unsubscribeFocus();
      unsubscribe();
    };
  }, [navigation]);

  return {
    onFocus() {
      cancelPendingBlur();
      focusOwner.current = input.draftKey;
      interrupted.current = null;
    },
    onBlur() {
      if (Platform.OS !== "ios" || focusOwner.current !== input.draftKey) {
        releaseFocus();
        return;
      }
      cancelPendingBlur();
      if (AppState.currentState === "inactive") interrupted.current = input.draftKey;
      // UIKit can resign the editor before React Native delivers the inactive/route event.
      pendingBlur.current = requestAnimationFrame(() => {
        pendingBlur.current = null;
        const state = navigation.getState();
        const top = state?.routes[state.index]?.name;
        if (interrupted.current === input.draftKey || top === "ThreadUsageLimits") {
          interrupted.current = input.draftKey;
        } else {
          releaseFocus();
        }
      });
    },
  };
}

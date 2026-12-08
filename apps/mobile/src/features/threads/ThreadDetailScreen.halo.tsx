// Halo's thread screen additions. ThreadDetailScreen.tsx keeps only the hook-ups, so the daily
// upstream sync rarely conflicts there.
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useFocusEffect, useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { Keyboard } from "react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import type { SharedValue } from "react-native-reanimated";

import { useHardwareBack } from "../../lib/backHandler";
import { setReviewSelectedSectionId } from "../review/reviewState";
import { subscribeUsageLimitsSheetOpening } from "../usage/usageLimitsQuickSheet.halo";
import { LiveAccentColorContext } from "./live-activity-dots";
import { McpServerIconsProvider } from "./McpServerIconsContext";
import { modelAccentColor } from "./model-preset-switcher";
import type { ModelPresetRailHandle } from "./ModelPresetRail";
import { ThreadChangesPill } from "./ThreadChangesPill";
import type { ThreadChangeSummary } from "./thread-changes-summary";

/** The feed's providers, plus the live accent the thread's model tints activity with. */
export function HaloThreadFeedProviders(props: {
  readonly environmentId: EnvironmentId;
  readonly model: string;
  readonly provider: { readonly driver: string; readonly accentColor?: string } | undefined;
  readonly children: ReactNode;
}) {
  return (
    <LiveAccentColorContext
      value={modelAccentColor(props.model, props.provider?.driver, props.provider?.accentColor)}
    >
      <McpServerIconsProvider environmentId={props.environmentId}>
        {props.children}
      </McpServerIconsProvider>
    </LiveAccentColorContext>
  );
}

/** Live activity rows read this instead of ticking while the server is unreachable. */
export function useHaloActivityPauseLabel(connectionState: EnvironmentConnectionPhase) {
  const gt = useGT();
  return connectionState === "connected"
    ? null
    : connectionState === "reconnecting" || connectionState === "connecting"
      ? gt`Reconnecting…`
      : gt`Offline`;
}

/**
 * A tap on the feed collapses the composer unless the tap landed on one of the feed's own
 * controls. Controls report themselves during the touch; the check waits a microtask for them.
 */
export function useHaloFeedTapGuard() {
  const interactiveTapRef = useRef(false);
  return {
    onTouchStart: () => {
      interactiveTapRef.current = false;
    },
    onInteractiveTap: () => {
      interactiveTapRef.current = true;
    },
    unlessInteractive: (action: () => void) => {
      queueMicrotask(() => {
        if (!interactiveTapRef.current) {
          action();
        }
        interactiveTapRef.current = false;
      });
    },
  };
}

/** The composer's model switcher: open per draft, closed by back, blur, or a hidden composer. */
export function useHaloModelSwitcher(draftKey: string, canShow: boolean) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const railActions = useRef<ModelPresetRailHandle | null>(null);
  const registerModelPresetRailActions = useCallback((actions: ModelPresetRailHandle | null) => {
    railActions.current = actions;
  }, []);
  const showModelSwitcher = canShow && openKey === draftKey;
  if (openKey !== null && !showModelSwitcher) setOpenKey(null);
  const confirmModelSwitcher = () => {
    const rail = railActions.current;
    if (rail) rail.confirm();
    else setOpenKey(null);
  };
  useHardwareBack(showModelSwitcher, () => {
    const rail = railActions.current;
    if (rail) rail.cancel();
    else setOpenKey(null);
    return true;
  });
  useFocusEffect(useCallback(() => () => setOpenKey(null), []));
  return {
    showModelSwitcher,
    registerModelPresetRailActions,
    confirmModelSwitcher,
    onModelSwitcherOpenChange: (open: boolean) => setOpenKey(open ? draftKey : null),
  };
}

/** The pill above the composer that opens the thread's changes in review. */
export function HaloThreadChangesPill(props: {
  readonly summary: ThreadChangeSummary;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadKey: string;
}) {
  const navigation = useNavigation();
  const openChangeReview = () => {
    Keyboard.dismiss();
    setReviewSelectedSectionId(props.threadKey, props.summary.sectionId);
    navigation.navigate("ThreadReview", {
      environmentId: props.environmentId,
      threadId: props.threadId,
      ...(props.summary.repositoryCwd ? { repositoryCwd: props.summary.repositoryCwd } : {}),
    });
  };
  return <ThreadChangesPill summary={props.summary} onPress={openChangeReview} />;
}

const USAGE_SHEET_BLUR_TIMEOUT_MS = 800;
const USAGE_SHEET_KEYBOARD_RETURN_TIMEOUT_MS = 500;

/**
 * Freezes the feed while the usage sheet opens and closes, so the keyboard hiding under the sheet
 * and coming back after it doesn't scroll the chat. A thread that had the keyboard stays frozen
 * until the composer's focus restore brings it back.
 */
export function useHaloUsageSheetListFreeze(freeze: SharedValue<boolean>) {
  const isFocused = useIsFocused();
  const ownedRef = useRef(false);
  const hadKeyboardRef = useRef(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearBlurTimer = useEffectEvent(() => {
    if (blurTimerRef.current !== null) clearTimeout(blurTimerRef.current);
    blurTimerRef.current = null;
  });
  const release = useEffectEvent(() => {
    clearBlurTimer();
    if (!ownedRef.current) return;
    ownedRef.current = false;
    freeze.set(false);
  });

  const onOpening = useEffectEvent(() => {
    if (!isFocused) return;
    hadKeyboardRef.current = KeyboardController.isVisible();
    ownedRef.current = true;
    freeze.set(true);
    clearBlurTimer();
    // The sheet may never take focus (a refused navigation); never leave the feed frozen.
    blurTimerRef.current = setTimeout(() => release(), USAGE_SHEET_BLUR_TIMEOUT_MS);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- freezes the native list before UIKit presents the usage sheet and hides the keyboard
  useEffect(() => {
    const unsubscribe = subscribeUsageLimitsSheetOpening(() => onOpening());
    return () => {
      unsubscribe();
      release();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the freeze once the chat has its window and keyboard back
  useEffect(() => {
    if (!isFocused) {
      clearBlurTimer();
      return;
    }
    if (!ownedRef.current) return;
    if (!hadKeyboardRef.current || KeyboardController.isVisible()) {
      const frame = requestAnimationFrame(() => release());
      return () => cancelAnimationFrame(frame);
    }
    const stopWaiting = () => {
      shown.remove();
      clearTimeout(fallback);
    };
    const finish = () => {
      stopWaiting();
      release();
    };
    const shown = KeyboardEvents.addListener("keyboardDidShow", finish);
    const fallback = setTimeout(finish, USAGE_SHEET_KEYBOARD_RETURN_TIMEOUT_MS);
    return stopWaiting;
  }, [isFocused]);
}

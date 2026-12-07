// Halo's thread screen additions. ThreadDetailScreen.tsx keeps only the hook-ups, so the daily
// upstream sync rarely conflicts there.
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { Keyboard } from "react-native";

import { useHardwareBack } from "../../lib/backHandler";
import { setReviewSelectedSectionId } from "../review/reviewState";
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

import { useAtomValue } from "@effect/atom-react";
import {
  pingUnreadCount,
  threadNeedsAttention,
  workspaceBadges,
} from "@t3tools/client-runtime/state/workspace-badges";
import * as Atom from "effect/reactivity/Atom";
import { requireNativeView } from "expo";
import { useGT } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Keyboard,
  Modal,
  Pressable,
  View,
  type ViewInstance,
  type ViewProps,
  useWindowDimensions,
} from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { SlideInLeft, useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { canOpenPlaces } from "../../../lib/androidNavigationStyle";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { useEnvironmentQuery } from "../../../state/query";
import { steadyNavigationThreadShellsAtom } from "../../../state/threads";
import { teamRelayEnvironment, useMessagingEnvironmentId } from "../../messaging/messagingState";
import { PlacesButtonContext } from "./PlacesButton";
import { PlacesMenu } from "./PlacesMenu";
import { useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import { selectedPlace, workspacePlaces } from "./navigation-tab-order";
import { useEnabledNavigationTabs } from "./navigation-tabs";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";

const GestureExclusion = requireNativeView<ViewProps>("T3NativeControls");
const EDGE_WIDTH = 26;
const EDGE_HEIGHT = 200;

const noAttention = Atom.make(0);
const threadAttention = Atom.make((get) =>
  get(steadyNavigationThreadShellsAtom).reduce(
    (count, row) => count + Number(threadNeedsAttention(row)),
    0,
  ),
);

export function PlacesDrawer(props: {
  readonly children: ReactNode;
  readonly usesSplitView: boolean;
  readonly route: string | undefined;
}) {
  const gt = useGT();
  const enabled = canOpenPlaces(props.usesSplitView, props.route);
  const [open, setOpen] = useState(false);
  if (!enabled && open) setOpen(false);
  const button = useRef<ViewInstance>(null);
  const closeButton = useRef<ViewInstance>(null);
  const { width, height } = useWindowDimensions();
  const edgeInset = Math.max(0, (height - EDGE_HEIGHT) / 2);
  const swipeEnabled = enabled && !open;
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const selectTab = useSelectWorkspaceTab();
  const tab = useWorkspaceTabsSelector((state) => state.selectedTab) ?? "threads";
  const places = workspacePlaces(useEnabledNavigationTabs());
  const environmentId = useMessagingEnvironmentId();
  const overview = useEnvironmentQuery(
    environmentId && enabled && places.includes("messaging")
      ? teamRelayEnvironment.chatOverview({ environmentId, input: {} })
      : null,
  );
  const threads = useAtomValue(
    enabled && places.includes("threads") ? threadAttention : noAttention,
  );
  const { badges, total } = workspaceBadges(places, {
    threads,
    messaging: pingUnreadCount(overview.data?.channels ?? []),
  });
  const show = () => {
    Keyboard.dismiss();
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => {
      if (button.current) AccessibilityInfo.sendAccessibilityEvent(button.current, "focus");
    });
  };
  const edge = usePanGesture({
    enabled: swipeEnabled,
    hitSlop: { left: 0, width: EDGE_WIDTH, vertical: -edgeInset },
    activeOffsetX: 32,
    failOffsetY: [-12, 12],
    runOnJS: true,
    onActivate: show,
  });
  // Stays through a pushed screen: the panes beneath keep their header and must not lose the button.
  const trigger = !props.usesSplitView ? (
    <Pressable
      ref={button}
      accessibilityRole="button"
      accessibilityLabel={
        total ? gt`Open menu, items needing attention: ${{ total }}` : gt`Open menu`
      }
      onPress={enabled ? show : undefined}
      className="size-12 items-center justify-center"
    >
      <SymbolView
        name="line.3.horizontal"
        size={24}
        tintColorClassName="accent-header-foreground"
      />
      {total > 0 ? (
        <View className="absolute right-1.5 top-1.5 size-3 rounded-full border-2 border-header bg-primary" />
      ) : null}
    </Pressable>
  ) : null;
  return (
    <PlacesButtonContext value={trigger}>
      <GestureDetector gesture={edge}>
        <View className="flex-1" importantForAccessibility={open ? "no-hide-descendants" : "auto"}>
          {props.children}
          {swipeEnabled ? (
            <GestureExclusion
              pointerEvents="none"
              accessible={false}
              style={{
                position: "absolute",
                left: 0,
                top: edgeInset,
                bottom: edgeInset,
                width: EDGE_WIDTH,
              }}
            />
          ) : null}
        </View>
      </GestureDetector>
      {open ? (
        <Modal
          transparent
          statusBarTranslucent
          navigationBarTranslucent
          onRequestClose={close}
          onShow={() => {
            if (closeButton.current)
              AccessibilityInfo.sendAccessibilityEvent(closeButton.current, "focus");
          }}
        >
          <Pressable accessible={false} onPress={close} className="absolute inset-0 bg-black/50" />
          <Animated.View
            accessibilityViewIsModal
            importantForAccessibility="yes"
            entering={reduced ? undefined : SlideInLeft.duration(200)}
            className="flex-1 border-r border-border bg-screen"
            style={{
              width: Math.min(width * 0.86, 320),
              paddingTop: insets.top,
              paddingBottom: insets.bottom,
              paddingLeft: insets.left,
            }}
          >
            <PlacesMenu
              places={places}
              selected={selectedPlace(tab, props.route)}
              badges={badges}
              closeRef={closeButton}
              onClose={close}
              onSelect={(place) => {
                close();
                selectTab(place);
              }}
            />
          </Animated.View>
        </Modal>
      ) : null}
    </PlacesButtonContext>
  );
}

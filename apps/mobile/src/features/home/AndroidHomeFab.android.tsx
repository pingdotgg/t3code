import { useAtomValue } from "@effect/atom-react";
import { use, useCallback, useRef, useState, type ComponentProps } from "react";
import {
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { ScrollComposeButton } from "../../components/ScrollComposeButton.android";
import { botTargetAtom } from "../../state/bot";
import { BotFab } from "../bot/BotFab";
import {
  androidHomeFabPosition,
  type AndroidHomeFabLayout as SharedAndroidHomeFabLayout,
} from "./AndroidHomeFab.shared";
import { useWorkspaceState } from "../../state/workspace";
import { FabScrollContext, FabSuppressionContext, FabTopContext } from "./FabScrollContext";
import { updateFabScroll } from "./fab-scroll";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import {
  WorkspaceTabsContext,
  useWorkspaceTabControls,
} from "../layout/workspace/WorkspaceTabsContext";
import {
  FLOATING_TABS,
  floatingTabsBarWidth,
  floatingTabsComposePosition,
  floatingTabsMetrics,
} from "../layout/workspace/floating-workspace-tabs";
import { useEnabledNavigationTabs } from "../layout/workspace/navigation-tabs";
import { useSoftKeyboardShowing } from "../keyboard/useSoftKeyboardShowing";
import {
  useAppearancePreferences,
  useAndroidFloatingTabs,
} from "../settings/appearance/AppearancePreferencesProvider";

const BOT_FAB_GAP = 16;
const BOT_CAPSULE_MAX_WIDTH = 300;

export function AndroidHomeFabLayout(props: ComponentProps<typeof SharedAndroidHomeFabLayout>) {
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const insets = useSafeAreaInsets();
  const { appearance } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const [layoutWidth, setLayoutWidth] = useState<number | null>(null);
  const { state } = useWorkspaceState();
  const botTarget = useAtomValue(botTargetAtom);
  const [expanded, setExpanded] = useState(true);
  const { scale, fabSize, iconSize } = useAndroidControlSizing();
  const enabledTabs = useEnabledNavigationTabs();
  const floatingWidth = props.paneWidth ?? layoutWidth;
  const barWidth =
    floatingWidth === null ? undefined : floatingTabsBarWidth(floatingWidth, insets.left);
  const size = floatingTabsEnabled
    ? floatingTabsMetrics(enabledTabs.length + 1, scale, fabSize, barWidth).height
    : fabSize;
  const workspace = useWorkspaceTabControls();
  const keyboardVisible = useSoftKeyboardShowing();
  const scrollState = useRef({ anchor: 0, expanded: true });
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const next = updateFabScroll(
      scrollState.current,
      contentOffset.y,
      contentSize.height - layoutMeasurement.height,
    );
    if (next.expanded !== scrollState.current.expanded) setExpanded(next.expanded);
    scrollState.current = next;
  };

  const parentAcquireSuppression = use(FabSuppressionContext);
  const [suppressedCount, setSuppressedCount] = useState(0);
  const acquireSuppression = useCallback(() => {
    let released = false;
    setSuppressedCount((count) => count + 1);
    return () => {
      if (released) return;
      released = true;
      setSuppressedCount((count) => Math.max(0, count - 1));
    };
  }, []);
  const suppressionContext = props.disabled ? parentAcquireSuppression : acquireSuppression;

  const active = !props.disabled;
  const fabActive =
    active &&
    suppressedCount === 0 &&
    (!props.sidebar || floatingTabsEnabled) &&
    state.hasConnections;
  // Where the rail holds New thread instead, the bot button takes the FAB's slot.
  const botActive = botTarget !== null && active && suppressedCount === 0 && state.hasConnections;
  const buttonsShown = !keyboardVisible && floatingWidth !== null;
  const showFab = fabActive && buttonsShown;
  const fabPosition = androidHomeFabPosition(insets.bottom, props.sidebar);
  const composePosition = floatingTabsEnabled
    ? floatingTabsComposePosition(insets.bottom, size, props.paneWidth)
    : fabPosition;
  const botLift = botActive && fabActive ? size + BOT_FAB_GAP : 0;
  const botRight: number =
    botLift === 0
      ? fabPosition.right
      : "right" in composePosition && composePosition.right !== undefined
        ? composePosition.right
        : Math.max(
            0,
            (floatingWidth ?? composePosition.left + composePosition.width) -
              (composePosition.left + composePosition.width),
          );
  const botPosition = {
    right: botRight,
    bottom: botLift === 0 ? fabPosition.bottom : composePosition.bottom + botLift,
  };
  const botMaxWidth = Math.max(
    size,
    Math.min(BOT_CAPSULE_MAX_WIDTH, (floatingWidth ?? BOT_CAPSULE_MAX_WIDTH) - botRight - 16),
  );
  const bottomClearance = floatingTabsEnabled
    ? insets.bottom + FLOATING_TABS.bottom + FLOATING_TABS.edge + size + botLift
    : Math.max(workspace?.bottomClearance ?? 0, fabPosition.bottom + size + botLift + 16);
  const context =
    active && (floatingTabsEnabled || fabActive || botActive) && workspace
      ? { ...workspace, bottomClearance }
      : workspace;
  // Floating navigation already reports its row, FAB included, through bottomClearance.
  const fabTop =
    (fabActive || botActive) && !floatingTabsEnabled
      ? fabPosition.bottom + size + botLift
      : undefined;
  const contentInsets =
    active && props.reserveSafeAreaBottom
      ? floatingTabsEnabled
        ? { ...insets, bottom: bottomClearance }
        : fabTop !== undefined
          ? { ...insets, bottom: Math.max(insets.bottom, fabTop) }
          : insets
      : insets;

  // Remount only the FAB when its font or pane changes to clear the cached expanded width.
  // Floating navigation shares this row; Material split views put New thread in the rail.
  return (
    <View className="flex-1" onLayout={(event) => setLayoutWidth(event.nativeEvent.layout.width)}>
      <WorkspaceTabsContext value={context}>
        <FabScrollContext value={onScroll}>
          <FabTopContext value={fabTop}>
            <FabSuppressionContext value={suppressionContext}>
              <SafeAreaInsetsContext value={contentInsets}>{props.children}</SafeAreaInsetsContext>
            </FabSuppressionContext>
          </FabTopContext>
        </FabScrollContext>
      </WorkspaceTabsContext>
      {showFab ? (
        <ScrollComposeButton
          key={`${appearance.baseFontSize}:${fontScale}:${floatingWidth}`}
          size={size}
          expanded={floatingTabsEnabled ? false : expanded}
          onPress={props.onStartNewTask}
          className="absolute"
          style={composePosition}
        />
      ) : null}
      {botActive && buttonsShown ? (
        <BotFab
          target={botTarget}
          size={size}
          iconSize={iconSize}
          maxWidth={botMaxWidth}
          style={botPosition}
        />
      ) : null}
    </View>
  );
}

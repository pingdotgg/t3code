import { Box, Column, HorizontalFloatingToolbar, Icon, Text } from "@expo/ui/jetpack-compose";
import {
  Shapes,
  alpha,
  animated,
  background,
  clip,
  fillMaxWidth,
  graphicsLayer,
  height,
  padding,
  spring,
  width,
} from "@expo/ui/jetpack-compose/modifiers";
import { processColor, type ImageSourcePropType } from "react-native";
import Animated, { interpolate, useAnimatedStyle } from "react-native-reanimated";

import { PULL_THRESHOLD as THRESHOLD } from "@t3tools/client-runtime/pull-action-wheel";
import { THREAD_PULL_DIRECTIONS } from "@t3tools/client-runtime/thread-pull-settings";
import {
  PULL_STAGE_EMERGING,
  PULL_STAGE_OPEN,
  PullActionScrim,
  pullItemState,
  usePullWheelView,
  useTonePalette,
  type PullAction,
  type PullActionWheelState,
  type PullWheelView,
  type TonePalette,
} from "./PullActionWheel";
import { NativeThemeHost } from "./ui/NativeThemeHost.android";

export const COMPOSE_WHEEL_SCRIM_OPACITY = 0;

const ICONS: Partial<Record<string, ImageSourcePropType>> = {
  checkmark: require("../../assets/icons/check.xml"),
  "square.and.pencil": require("../../assets/icons/compose.xml"),
  clock: require("../../assets/icons/clock.xml"),
  archivebox: require("../../assets/icons/archive.xml"),
  pin: require("../../assets/icons/pin.xml"),
  "pin.slash": require("../../assets/icons/pin-off.xml"),
  "arrow.left": require("../../assets/icons/arrow-left.xml"),
};

const SPATIAL = spring({ dampingRatio: 0.8, stiffness: 380 });
const EFFECTS = { animationSpec: spring({ dampingRatio: 1, stiffness: 1600 }) };

const ITEM_WIDTH = 64;
const ITEM_HEIGHT = 56;
const ITEM_INSET = 4;
const ICON_SIZE = 24;
const LABEL_GAP = 2;
const PILL = Shapes.RoundedCorner(ITEM_HEIGHT / 2);
const TONAL_ALPHA = 0.18;
const DISABLED_ALPHA = 0.38;
const SHADOW_ROOM = 12;

function iconSource(action: PullAction) {
  return ICONS[typeof action.icon === "string" ? action.icon : action.icon.ios];
}

function withAlpha(color: string, value: number) {
  const argb = processColor(color);
  if (typeof argb !== "number") return color;
  return `rgba(${(argb >> 16) & 255}, ${(argb >> 8) & 255}, ${argb & 255}, ${value})`;
}

export function PullActionComposeWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly bottom: number;
  readonly screenColor: string;
}) {
  const { distance, actions } = props.wheel;
  const view = usePullWheelView(props.wheel);
  const palette = useTonePalette(props.screenColor);
  const appearStyle = useAnimatedStyle(() => {
    const value = distance.get();
    return {
      opacity: interpolate(value, [THRESHOLD * 0.15, THRESHOLD * 0.35], [0, 1], "clamp"),
      transform: [{ translateY: interpolate(value, [0, THRESHOLD], [20, 0], "clamp") }],
    };
  });
  const scale = view.stage === PULL_STAGE_OPEN ? 1 : view.stage === PULL_STAGE_EMERGING ? 0.9 : 0.8;

  return (
    <>
      {COMPOSE_WHEEL_SCRIM_OPACITY > 0 ? (
        <PullActionScrim
          distance={distance}
          bottom={props.bottom}
          screenColor={props.screenColor}
          opacity={COMPOSE_WHEEL_SCRIM_OPACITY}
        />
      ) : null}
      <Animated.View
        pointerEvents="none"
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        className="absolute inset-x-0"
        style={[{ bottom: props.bottom - SHADOW_ROOM }, appearStyle]}
      >
        <NativeThemeHost
          matchContents={{ vertical: true }}
          ignoreSafeAreaKeyboardInsets
          style={{ width: "100%" }}
        >
          <Box
            contentAlignment="center"
            modifiers={[fillMaxWidth(), padding(0, SHADOW_ROOM, 0, SHADOW_ROOM)]}
          >
            <HorizontalFloatingToolbar
              modifiers={[
                graphicsLayer({
                  scaleX: animated(scale, SPATIAL),
                  scaleY: animated(scale, SPATIAL),
                  transformOriginY: 1,
                }),
              ]}
            >
              {actions.map((action, index) =>
                action === null ? (
                  <Box
                    key={THREAD_PULL_DIRECTIONS[index]}
                    modifiers={[width(ITEM_WIDTH), height(ITEM_HEIGHT)]}
                  />
                ) : (
                  <ToolbarItem
                    key={action.id}
                    view={view}
                    palette={palette}
                    action={action}
                    index={index}
                  />
                ),
              )}
            </HorizontalFloatingToolbar>
          </Box>
        </NativeThemeHost>
      </Animated.View>
    </>
  );
}

function ToolbarItem(props: {
  readonly view: PullWheelView;
  readonly palette: TonePalette;
  readonly action: PullAction;
  readonly index: number;
}) {
  const { view, palette, action, index } = props;
  const { picked, ready } = pullItemState(view, action, index);
  const tone = palette.tone[action.tone];
  const fill = ready ? tone : withAlpha(tone, picked ? TONAL_ALPHA : 0);
  const content = ready ? palette.onFill[action.tone] : tone;
  const source = iconSource(action);
  return (
    <Column
      verticalArrangement="center"
      horizontalAlignment="center"
      modifiers={[
        alpha(action.enabled ? 1 : DISABLED_ALPHA),
        clip(PILL),
        background(fill, EFFECTS),
        width(ITEM_WIDTH),
        height(ITEM_HEIGHT),
        padding(ITEM_INSET, 0, ITEM_INSET, 0),
      ]}
    >
      {source ? (
        <Icon source={source} size={ICON_SIZE} tint={picked ? content : undefined} />
      ) : null}
      <Text
        color={picked ? content : undefined}
        maxLines={1}
        overflow="ellipsis"
        modifiers={[padding(0, LABEL_GAP, 0, 0)]}
        style={{ typography: "labelMedium", textAlign: "center" }}
      >
        {action.label}
      </Text>
    </Column>
  );
}

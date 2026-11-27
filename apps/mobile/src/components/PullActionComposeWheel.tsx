import { Box, HorizontalFloatingToolbar, Icon, Row, Text } from "@expo/ui/jetpack-compose";
import {
  Shapes,
  alpha,
  animateContentSize,
  animated,
  background,
  clip,
  fillMaxWidth,
  graphicsLayer,
  height,
  padding,
  spring,
} from "@expo/ui/jetpack-compose/modifiers";
import { processColor, type ImageSourcePropType } from "react-native";
import Animated, { interpolate, useAnimatedStyle } from "react-native-reanimated";
import { useResolveClassNames } from "uniwind";

import { PULL_THRESHOLD as THRESHOLD } from "./pull-action-wheel";
import {
  PULL_STAGE_EMERGING,
  PULL_STAGE_OPEN,
  PullActionScrim,
  pullItemState,
  usePullWheelView,
  useToneColors,
  type PullAction,
  type PullActionTone,
  type PullActionWheelState,
  type PullWheelView,
} from "./PullActionWheel";
import { NativeThemeHost } from "./ui/NativeThemeHost.android";

export const COMPOSE_WHEEL_SCRIM_OPACITY = 0;

const ICONS: Partial<Record<string, ImageSourcePropType>> = {
  checkmark: require("../../assets/icons/check.xml"),
  "square.and.pencil": require("../../assets/icons/compose.xml"),
  clock: require("../../assets/icons/clock.xml"),
};

const SPATIAL = spring({ dampingRatio: 0.8, stiffness: 380 });
const EFFECTS = { animationSpec: spring({ dampingRatio: 1, stiffness: 1600 }) };
const WIDTH_DAMPING = 0.8;
const WIDTH_STIFFNESS = 380;

const ITEM_HEIGHT = 48;
const ITEM_INSET = 12;
const LABEL_TRAILING = 18;
const ICON_SIZE = 24;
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

function useComposePalette(screenColor: string) {
  const tone = useToneColors();
  const primaryForeground = String(useResolveClassNames("text-primary-foreground").color);
  const onFill: Record<PullActionTone, string> = {
    primary: primaryForeground,
    success: screenColor,
    warning: screenColor,
  };
  return { tone, onFill };
}

type ComposePalette = ReturnType<typeof useComposePalette>;

export function PullActionComposeWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly bottom: number;
  readonly screenColor: string;
}) {
  const { distance, actions } = props.wheel;
  const view = usePullWheelView(props.wheel);
  const palette = useComposePalette(props.screenColor);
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
              {actions.map((action, index) => (
                <ToolbarItem
                  key={action.id}
                  view={view}
                  palette={palette}
                  action={action}
                  index={index}
                />
              ))}
            </HorizontalFloatingToolbar>
          </Box>
        </NativeThemeHost>
      </Animated.View>
    </>
  );
}

function ToolbarItem(props: {
  readonly view: PullWheelView;
  readonly palette: ComposePalette;
  readonly action: PullAction;
  readonly index: number;
}) {
  const { view, palette, action, index } = props;
  const { picked, armed } = pullItemState(view, action, index);
  const tone = palette.tone[action.tone];
  const fill = armed ? tone : withAlpha(tone, picked ? TONAL_ALPHA : 0);
  const content = armed ? palette.onFill[action.tone] : tone;
  const source = iconSource(action);
  return (
    <Row
      verticalAlignment="center"
      horizontalArrangement={{ spacedBy: 8 }}
      modifiers={[
        alpha(action.enabled ? 1 : DISABLED_ALPHA),
        clip(PILL),
        background(fill, EFFECTS),
        animateContentSize(WIDTH_DAMPING, WIDTH_STIFFNESS),
        height(ITEM_HEIGHT),
        padding(ITEM_INSET, 0, picked ? LABEL_TRAILING : ITEM_INSET, 0),
      ]}
    >
      {source ? (
        <Icon source={source} size={ICON_SIZE} tint={picked ? content : undefined} />
      ) : null}
      {picked ? (
        <Text
          color={content}
          maxLines={1}
          softWrap={false}
          style={{ typography: "labelLarge", fontWeight: "600" }}
        >
          {action.label}
        </Text>
      ) : null}
    </Row>
  );
}

import {
  Capsule,
  GlassEffectContainer,
  HStack,
  Image,
  Namespace,
  Spacer,
  Text,
  VStack,
  ZStack,
} from "@expo/ui/swift-ui";
import {
  Animation,
  animation,
  font,
  foregroundStyle,
  frame,
  glassEffect,
  glassEffectId,
  offset,
  opacity,
} from "@expo/ui/swift-ui/modifiers";
import { useId, type ComponentProps } from "react";
import Animated, { interpolate, useAnimatedStyle } from "react-native-reanimated";
import { useResolveClassNames } from "uniwind";

import { PULL_THRESHOLD as THRESHOLD } from "@t3tools/client-runtime/pull-action-wheel";
import { THREAD_PULL_DIRECTIONS } from "@t3tools/client-runtime/thread-pull-settings";
import {
  usePullWheelView,
  useToneColors,
  type PullAction,
  type PullActionTone,
  type PullActionWheelState,
  type PullWheelView,
} from "./PullActionWheel";
import { NativeThemeHost } from "./ui/NativeThemeHost";

const SPRING = Animation.spring({ response: 0.42, dampingFraction: 0.72 });

const ITEM = 68;
const BAR_HEIGHT = 56;
const BAR_PADDING = 4;
const LENS_GROW = 8;
const LENS_READY_SWELL = 6;
const LENS_HIDDEN_SHRINK = 16;
const LENS_SYMBOL = 19;
const LENS_SYMBOL_HEIGHT = LENS_SYMBOL + 5;
const HOST_WIDTH = 280;
const STACK_HEIGHT = BAR_HEIGHT + LENS_GROW + LENS_READY_SWELL;
const HOST_HEIGHT = STACK_HEIGHT + 16;

const DISABLED_OPACITY = 0.35;

type SystemName = NonNullable<ComponentProps<typeof Image>["systemName"]>;

function systemName(action: PullAction) {
  return (typeof action.icon === "string" ? action.icon : action.icon.ios) as SystemName;
}

function slotX(index: number, count: number) {
  return (index - (count - 1) / 2) * ITEM;
}

function useGlassPalette(screenColor: string) {
  const tone = useToneColors();
  const primaryForeground = String(useResolveClassNames("text-primary-foreground").color);
  const onFill: Record<PullActionTone, string> = {
    primary: primaryForeground,
    success: screenColor,
    warning: screenColor,
    neutral: screenColor,
  };
  return {
    tone,
    onFill,
    foreground: String(useResolveClassNames("text-foreground").color),
    muted: String(useResolveClassNames("text-foreground-muted").color),
  };
}

type GlassPalette = ReturnType<typeof useGlassPalette>;

export function PullActionGlassWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly bottom: number;
  readonly screenColor: string;
}) {
  const { distance } = props.wheel;
  const view = usePullWheelView(props.wheel);
  const palette = useGlassPalette(props.screenColor);
  const appearStyle = useAnimatedStyle(() => {
    const value = distance.get();
    return {
      opacity: interpolate(value, [THRESHOLD * 0.15, THRESHOLD * 0.45], [0, 1], "clamp"),
      transform: [
        { translateY: interpolate(value, [0, THRESHOLD], [20, 0], "clamp") },
        { scale: interpolate(value, [0, THRESHOLD], [0.8, 1], "clamp") },
      ],
    };
  });

  return (
    <Animated.View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      className="absolute inset-x-0 items-center"
      style={[{ bottom: props.bottom, transformOrigin: "50% 100%" }, appearStyle]}
    >
      <NativeThemeHost
        pointerEvents="none"
        alignment="bottom"
        style={{ width: HOST_WIDTH, height: HOST_HEIGHT }}
      >
        <LensWheel wheel={props.wheel} view={view} palette={palette} />
      </NativeThemeHost>
    </Animated.View>
  );
}

function LensWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly view: PullWheelView;
  readonly palette: GlassPalette;
}) {
  const namespaceId = useId();
  const { view, palette } = props;
  const { actions } = props.wheel;
  const count = actions.length;
  const shownAction = actions[view.shown];
  const lensVisible = view.selected >= 0;
  const lensTint =
    lensVisible && view.ready && shownAction?.enabled ? palette.tone[shownAction.tone] : null;
  const lensShrink = lensVisible ? 0 : LENS_HIDDEN_SHRINK;
  const lensSwell = lensTint ? LENS_READY_SWELL : 0;
  return (
    <Namespace id={namespaceId}>
      <ZStack
        modifiers={[
          frame({ height: STACK_HEIGHT }),
          animation(SPRING, view.selected),
          animation(SPRING, view.ready),
        ]}
      >
        <Capsule
          modifiers={[
            foregroundStyle("clear"),
            frame({ width: count * ITEM + BAR_PADDING * 2, height: BAR_HEIGHT }),
            glassEffect({ glass: { variant: "regular" }, shape: "capsule" }),
          ]}
        />
        <GlassEffectContainer>
          <Capsule
            modifiers={[
              foregroundStyle("clear"),
              frame({
                width: ITEM + LENS_GROW + lensSwell - lensShrink,
                height: BAR_HEIGHT + LENS_GROW + lensSwell - lensShrink,
              }),
              glassEffect({
                glass: lensTint ? { variant: "regular", tint: lensTint } : { variant: "clear" },
                shape: "capsule",
              }),
              glassEffectId("lens", namespaceId),
              offset({ x: slotX(view.shown, count) }),
              opacity(lensVisible ? 1 : 0),
            ]}
          />
        </GlassEffectContainer>
        <HStack spacing={0}>
          {actions.map((action, index) =>
            action === null ? (
              <Spacer
                key={THREAD_PULL_DIRECTIONS[index]}
                modifiers={[frame({ width: ITEM, height: BAR_HEIGHT })]}
              />
            ) : (
              <LensItem
                key={action.id}
                view={view}
                palette={palette}
                action={action}
                index={index}
              />
            ),
          )}
        </HStack>
      </ZStack>
    </Namespace>
  );
}

function LensItem(props: {
  readonly view: PullWheelView;
  readonly palette: GlassPalette;
  readonly action: PullAction;
  readonly index: number;
}) {
  const { view, palette, action, index } = props;
  const picked = view.selected === index;
  const ready = picked && view.ready && action.enabled;
  const tone = palette.tone[action.tone];
  const symbolColor = ready ? palette.onFill[action.tone] : picked ? tone : palette.foreground;
  const labelColor = ready ? palette.onFill[action.tone] : picked ? tone : palette.muted;
  return (
    <VStack
      spacing={2}
      modifiers={[
        frame({ width: ITEM, height: BAR_HEIGHT }),
        opacity(action.enabled ? 1 : DISABLED_OPACITY),
      ]}
    >
      <Image
        systemName={systemName(action)}
        modifiers={[
          font({ size: LENS_SYMBOL, weight: "semibold" }),
          foregroundStyle(symbolColor),
          frame({ height: LENS_SYMBOL_HEIGHT }),
        ]}
      />
      <Text modifiers={[font({ size: 10, weight: "semibold" }), foregroundStyle(labelColor)]}>
        {action.label}
      </Text>
    </VStack>
  );
}

import {
  Capsule,
  GlassEffectContainer,
  HStack,
  Image,
  Namespace,
  Text,
  VStack,
  ZStack,
  useNativeState,
} from "@expo/ui/swift-ui";
import {
  Animation,
  animation,
  contentTransition,
  font,
  foregroundStyle,
  frame,
  glassEffect,
  glassEffectId,
  offset,
  opacity,
  padding,
  scaleEffect,
  symbolEffect,
} from "@expo/ui/swift-ui/modifiers";
import { useId, useState, type ComponentProps } from "react";
import Animated, {
  interpolate,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
} from "react-native-reanimated";
import { useResolveClassNames } from "uniwind";

import { PULL_THRESHOLD as THRESHOLD } from "./pull-action-wheel";
import {
  PullActionScrim,
  useToneColors,
  type PullAction,
  type PullActionTone,
  type PullActionWheelState,
} from "./PullActionWheel";
import { NativeThemeHost } from "./ui/NativeThemeHost";

export type GlassWheelVariant = "droplets" | "lens";

export const GLASS_WHEEL_VARIANT: GlassWheelVariant = "droplets";
export const GLASS_WHEEL_SCRIM_OPACITY = 0;

const STAGE_HIDDEN = 0;
const STAGE_EMERGING = 1;
const STAGE_OPEN = 2;
const EMERGE_AT = 0.25;
const OPEN_AT = 0.6;

const SPRING = Animation.spring({ response: 0.42, dampingFraction: 0.72 });

const HOST_WIDTH = 280;
const HOST_HEIGHT = 124;

const DROPLET = 48;
const DROPLET_STEP = 64;
const DROPLET_BLEND = 10;
const DROPLET_SYMBOL = 20;

const ITEM = 68;
const BAR_HEIGHT = 56;
const BAR_PADDING = 4;
const LENS_GROW = 8;
const LENS_SYMBOL = 19;

const DISABLED_OPACITY = 0.35;

type SystemName = NonNullable<ComponentProps<typeof Image>["systemName"]>;

function systemName(action: PullAction) {
  return (typeof action.icon === "string" ? action.icon : action.icon.ios) as SystemName;
}

function slotX(index: number, count: number, step: number) {
  return (index - (count - 1) / 2) * step;
}

function pullStage(distance: number) {
  "worklet";
  if (distance < THRESHOLD * EMERGE_AT) return STAGE_HIDDEN;
  return distance < THRESHOLD * OPEN_AT ? STAGE_EMERGING : STAGE_OPEN;
}

function useGlassWheelView(wheel: PullActionWheelState) {
  const { distance, armedAt, selected } = wheel;
  const [view, setView] = useState({
    stage: STAGE_HIDDEN,
    selected: -1,
    shown: wheel.defaultIndex,
    armed: false,
  });
  const show = (stage: number, picked: number, armed: boolean) =>
    setView((previous) => ({
      stage,
      selected: picked,
      shown: picked >= 0 ? picked : previous.shown,
      armed,
    }));
  useAnimatedReaction(
    () => ({
      stage: pullStage(distance.get()),
      selected: selected.get(),
      armed: armedAt.get() !== null,
    }),
    (next, previous) => {
      if (
        previous &&
        next.stage === previous.stage &&
        next.selected === previous.selected &&
        next.armed === previous.armed
      ) {
        return;
      }
      runOnJS(show)(next.stage, next.selected, next.armed);
    },
  );
  return view;
}

type GlassWheelView = ReturnType<typeof useGlassWheelView>;

function useArmedBounce(wheel: PullActionWheelState, index: number) {
  const { armedAt, selected } = wheel;
  const trigger = useNativeState(0);
  const bounce = () => trigger.set(trigger.get() + 1);
  useAnimatedReaction(
    () => armedAt.get() !== null && selected.get() === index,
    (armed, previous) => {
      if (armed && previous === false) runOnJS(bounce)();
    },
  );
  return trigger;
}

function useGlassPalette(screenColor: string) {
  const tone = useToneColors();
  const primaryForeground = String(useResolveClassNames("text-primary-foreground").color);
  const onFill: Record<PullActionTone, string> = {
    primary: primaryForeground,
    success: screenColor,
    warning: screenColor,
  };
  return {
    tone,
    onFill,
    foreground: String(useResolveClassNames("text-foreground").color),
    muted: String(useResolveClassNames("text-foreground-muted").color),
  };
}

type GlassPalette = ReturnType<typeof useGlassPalette>;

function itemState(view: GlassWheelView, action: PullAction, index: number) {
  const picked = view.stage === STAGE_OPEN && view.selected === index;
  return { picked, armed: picked && view.armed && action.enabled };
}

export function PullActionGlassWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly bottom: number;
  readonly screenColor: string;
}) {
  const { distance } = props.wheel;
  const view = useGlassWheelView(props.wheel);
  const palette = useGlassPalette(props.screenColor);
  const appearStyle = useAnimatedStyle(() => {
    const value = distance.get();
    return {
      opacity: interpolate(value, [THRESHOLD * 0.15, THRESHOLD * 0.35], [0, 1], "clamp"),
      transform: [{ translateY: interpolate(value, [0, THRESHOLD], [20, 0], "clamp") }],
    };
  });

  return (
    <>
      {GLASS_WHEEL_SCRIM_OPACITY > 0 ? (
        <PullActionScrim
          distance={distance}
          bottom={props.bottom}
          screenColor={props.screenColor}
          opacity={GLASS_WHEEL_SCRIM_OPACITY}
        />
      ) : null}
      <Animated.View
        pointerEvents="none"
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        className="absolute inset-x-0 items-center"
        style={[{ bottom: props.bottom }, appearStyle]}
      >
        <NativeThemeHost
          pointerEvents="none"
          alignment="bottom"
          style={{ width: HOST_WIDTH, height: HOST_HEIGHT }}
        >
          {GLASS_WHEEL_VARIANT === "lens" ? (
            <LensWheel wheel={props.wheel} view={view} palette={palette} />
          ) : (
            <DropletWheel wheel={props.wheel} view={view} palette={palette} />
          )}
        </NativeThemeHost>
      </Animated.View>
    </>
  );
}

function DropletWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly view: GlassWheelView;
  readonly palette: GlassPalette;
}) {
  const namespaceId = useId();
  const { view, palette } = props;
  const { actions } = props.wheel;
  const shownAction = actions[view.shown];
  const labelVisible = view.stage === STAGE_OPEN && view.selected >= 0;
  const labelColor =
    labelVisible && view.armed && shownAction ? palette.tone[shownAction.tone] : palette.foreground;
  return (
    <Namespace id={namespaceId}>
      <VStack
        spacing={8}
        modifiers={[
          animation(SPRING, view.stage),
          animation(SPRING, view.selected),
          animation(SPRING, view.armed),
        ]}
      >
        <Text
          modifiers={[
            font({ size: 12, weight: "semibold" }),
            foregroundStyle(labelColor),
            contentTransition("interpolate"),
            padding({ horizontal: 10, vertical: 4 }),
            glassEffect({ glass: { variant: "regular" }, shape: "capsule" }),
            scaleEffect(labelVisible ? 1 : 0.8),
            offset({ x: slotX(view.shown, actions.length, DROPLET_STEP) }),
            opacity(labelVisible ? 1 : 0),
          ]}
        >
          {shownAction?.label ?? ""}
        </Text>
        <GlassEffectContainer spacing={DROPLET_BLEND}>
          <ZStack>
            {actions.map((action, index) => (
              <Droplet
                key={action.id}
                wheel={props.wheel}
                view={view}
                palette={palette}
                action={action}
                index={index}
                namespaceId={namespaceId}
              />
            ))}
          </ZStack>
        </GlassEffectContainer>
      </VStack>
    </Namespace>
  );
}

function Droplet(props: {
  readonly wheel: PullActionWheelState;
  readonly view: GlassWheelView;
  readonly palette: GlassPalette;
  readonly action: PullAction;
  readonly index: number;
  readonly namespaceId: string;
}) {
  const { view, palette, action, index } = props;
  const bounce = useArmedBounce(props.wheel, index);
  const { picked, armed } = itemState(view, action, index);
  const open = view.stage === STAGE_OPEN;
  const tone = palette.tone[action.tone];
  const scale =
    view.stage === STAGE_HIDDEN ? 0.6 : picked ? 1.15 : view.stage === STAGE_EMERGING ? 0.9 : 1;
  const symbolVisible = open || index === props.wheel.defaultIndex;
  const symbolOpacity = symbolVisible ? (action.enabled ? 1 : DISABLED_OPACITY) : 0;
  return (
    <ZStack
      modifiers={[
        frame({ width: DROPLET, height: DROPLET }),
        glassEffect({
          glass: armed ? { variant: "regular", tint: tone } : { variant: "regular" },
          shape: "circle",
        }),
        glassEffectId(action.id, props.namespaceId),
        scaleEffect(scale),
        offset({ x: open ? slotX(index, props.wheel.actions.length, DROPLET_STEP) : 0 }),
      ]}
    >
      <Image
        systemName={systemName(action)}
        modifiers={[
          font({ size: DROPLET_SYMBOL, weight: "semibold" }),
          foregroundStyle(armed ? palette.onFill[action.tone] : picked ? tone : palette.foreground),
          opacity(symbolOpacity),
          symbolEffect({ effect: "bounce" }, { value: bounce }),
        ]}
      />
    </ZStack>
  );
}

function LensWheel(props: {
  readonly wheel: PullActionWheelState;
  readonly view: GlassWheelView;
  readonly palette: GlassPalette;
}) {
  const namespaceId = useId();
  const { view, palette } = props;
  const { actions } = props.wheel;
  const count = actions.length;
  const shownAction = actions[view.shown];
  const lensVisible = view.stage === STAGE_OPEN && view.selected >= 0;
  const lensTint =
    lensVisible && view.armed && shownAction?.enabled ? palette.tone[shownAction.tone] : null;
  const barScale = view.stage === STAGE_OPEN ? 1 : view.stage === STAGE_EMERGING ? 0.9 : 0.8;
  return (
    <Namespace id={namespaceId}>
      <ZStack
        modifiers={[
          scaleEffect(barScale),
          animation(SPRING, view.stage),
          animation(SPRING, view.selected),
          animation(SPRING, view.armed),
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
              frame({ width: ITEM + LENS_GROW, height: BAR_HEIGHT + LENS_GROW }),
              glassEffect({
                glass: lensTint ? { variant: "regular", tint: lensTint } : { variant: "clear" },
                shape: "capsule",
              }),
              glassEffectId("lens", namespaceId),
              scaleEffect(lensVisible ? 1 : 0.6),
              offset({ x: slotX(view.shown, count, ITEM) }),
              opacity(lensVisible ? 1 : 0),
            ]}
          />
        </GlassEffectContainer>
        <HStack spacing={0}>
          {actions.map((action, index) => (
            <LensItem
              key={action.id}
              wheel={props.wheel}
              view={view}
              palette={palette}
              action={action}
              index={index}
            />
          ))}
        </HStack>
      </ZStack>
    </Namespace>
  );
}

function LensItem(props: {
  readonly wheel: PullActionWheelState;
  readonly view: GlassWheelView;
  readonly palette: GlassPalette;
  readonly action: PullAction;
  readonly index: number;
}) {
  const { view, palette, action, index } = props;
  const bounce = useArmedBounce(props.wheel, index);
  const { picked, armed } = itemState(view, action, index);
  const tone = palette.tone[action.tone];
  const symbolColor = armed ? palette.onFill[action.tone] : picked ? tone : palette.foreground;
  const labelColor = armed ? palette.onFill[action.tone] : picked ? tone : palette.muted;
  return (
    <VStack
      spacing={2}
      modifiers={[
        frame({ width: ITEM, height: BAR_HEIGHT }),
        opacity(action.enabled ? 1 : DISABLED_OPACITY),
        scaleEffect(picked ? 1.08 : 1),
      ]}
    >
      <Image
        systemName={systemName(action)}
        modifiers={[
          font({ size: LENS_SYMBOL, weight: "semibold" }),
          foregroundStyle(symbolColor),
          symbolEffect({ effect: "bounce" }, { value: bounce }),
        ]}
      />
      <Text modifiers={[font({ size: 10, weight: "semibold" }), foregroundStyle(labelColor)]}>
        {action.label}
      </Text>
    </VStack>
  );
}

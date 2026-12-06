import { useGT } from "gt-react-native";
import { cn } from "../../lib/cn";
import { MOBILE_MOTION } from "../../lib/designTokens";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  FadeOut,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type EntryAnimationsValues,
} from "react-native-reanimated";

import { AppText } from "./AppText";
import { Button } from "./Button";
import { GlassSurface } from "./GlassSurface";
import { useControlTheme } from "./useControlTheme";
import { IconButton } from "./IconButton";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { SymbolView } from "./AppSymbol";
import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import { MOBILE_TYPOGRAPHY } from "../../lib/typography";

export type ToastProps = {
  readonly message: string;
  readonly description?: string;
  readonly singleLine?: boolean;
  readonly tone?: "default" | "success" | "warning" | "danger";
  readonly busy?: boolean;
  readonly action?: { readonly label: string; readonly onPress: () => void };
  /** Details a chevron beside the message reveals below it while `expanded`. */
  readonly children?: ReactNode;
  readonly expanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  /** The toast's height without its details, which stays put while they animate open. */
  readonly onCollapsedHeightChange?: (height: number) => void;
} & (
  | { readonly dismissMode: "swipe"; readonly onDismiss: () => void }
  | { readonly dismissMode?: "button"; readonly onDismiss?: () => void }
);

export function Toast(props: ToastProps) {
  return props.dismissMode === "swipe" ? (
    <SwipeableToast {...props} />
  ) : (
    <ToastContent {...props} />
  );
}

function ToastContent(props: ToastProps & { readonly glassReady?: boolean }) {
  const gt = useGT();
  const { fontScale } = useWindowDimensions();
  const { colorScheme } = useControlTheme();
  const typography = useScaledTextRole("footnote");
  const scale =
    Platform.OS === "android"
      ? (typography.fontSize / MOBILE_TYPOGRAPHY.footnote.fontSize) * fontScale
      : 1;
  const layoutScale = Math.min(scale, 1);
  const controlSize = Math.max(
    32,
    40 * layoutScale,
    typography.lineHeight * fontScale + 16 * layoutScale,
  );
  // Keep the full touch target in the layout; hitSlop cannot extend past a parent.
  const controlInset = Math.max(0, (48 - controlSize) / 2);
  const verticalPadding = 8 - controlInset;
  const borderRadius = Platform.OS === "ios" ? 28 : controlSize / 2 + 8;
  const { onCollapsedHeightChange } = props;
  // Explicit single-line notices reserve the action's width and truncate the text.
  const inlineAction =
    props.singleLine ||
    (!props.description && (Platform.OS === "android" ? scale : fontScale) < 1.5);
  const message =
    props.singleLine && props.description
      ? `${props.message}: ${props.description}`
      : props.message;
  const action = props.action ? (
    Platform.OS === "android" ? (
      <Pressable
        accessibilityRole="button"
        onPress={props.action.onPress}
        className="items-center justify-center active:opacity-70"
        style={{ minHeight: 48, minWidth: 48, paddingVertical: controlInset }}
      >
        <View
          className="items-center justify-center bg-secondary"
          style={{
            borderRadius: controlSize / 2,
            minHeight: controlSize,
            minWidth: 48,
            paddingHorizontal: 16 * layoutScale,
            paddingVertical: 8 * layoutScale,
          }}
        >
          <AppText
            textRole="footnote"
            className="text-center text-secondary-foreground"
            style={{ fontFamily: "sans-serif-medium" }}
          >
            {props.action.label}
          </AppText>
        </View>
      </Pressable>
    ) : (
      <Button label={props.action.label} onPress={props.action.onPress} size="compact" />
    )
  ) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces the toast message to VoiceOver through AccessibilityInfo
  useEffect(() => {
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(props.message);
  }, [props.message]);
  const surface = (
    <GlassSurface
      key={props.glassReady === false ? "entering" : "settled"}
      chrome={Platform.OS === "ios" && colorScheme === "dark" ? "none" : undefined}
      tintColor={Platform.OS === "ios" ? null : undefined}
      className={Platform.OS === "ios" ? "bg-transparent p-2" : undefined}
      style={{
        borderRadius,
        ...(Platform.OS === "android"
          ? {
              minHeight: 48,
              justifyContent: "center",
              paddingLeft: Math.max(16, 18 * layoutScale),
              paddingRight: 8,
              paddingVertical: verticalPadding,
            }
          : {}),
      }}
    >
      <View
        style={
          Platform.OS === "android" && action && !inlineAction
            ? { paddingTop: 14 - verticalPadding }
            : undefined
        }
        onLayout={
          onCollapsedHeightChange &&
          ((event) => {
            // The surface pads this block equally above and below.
            const { y, height } = event.nativeEvent.layout;
            onCollapsedHeightChange(height + y * 2);
          })
        }
      >
        <View
          className={cn(
            "flex-row items-center gap-3",
            // Match the leading inset to the action label's, which sits inside the button's padding.
            Platform.OS === "ios" && inlineAction && action && "pl-5",
            Platform.OS === "ios" && props.onExpandedChange && "pl-3",
          )}
          style={Platform.OS === "android" ? { gap: 12 * layoutScale } : undefined}
        >
          {props.busy ? (
            <AppActivityIndicator size={Platform.OS === "android" ? 20 * scale : "small"} />
          ) : (
            <SymbolView
              name={
                props.tone === "danger" || props.tone === "warning"
                  ? "exclamationmark.triangle"
                  : "checkmark.circle"
              }
              size={20 * scale}
              tintColorClassName={
                props.tone === "danger"
                  ? "accent-danger-foreground"
                  : props.tone === "warning"
                    ? "accent-warning-foreground"
                    : "accent-icon"
              }
            />
          )}
          <View
            className="min-w-0 flex-1"
            accessibilityLiveRegion="polite"
            style={
              Platform.OS === "android"
                ? { paddingVertical: action && !inlineAction ? 0 : controlInset }
                : undefined
            }
          >
            <AppText
              textRole="footnote"
              className="font-t3-semibold"
              numberOfLines={props.singleLine ? 1 : undefined}
              accessibilityLabel={props.singleLine ? message : undefined}
            >
              {message}
            </AppText>
            {props.description && !props.singleLine ? (
              <AppText textRole="label" className="text-foreground-muted">
                {props.description}
              </AppText>
            ) : null}
          </View>
          {inlineAction && action ? <View className="self-center">{action}</View> : null}
          {props.onExpandedChange ? (
            <Disclosure
              expanded={props.expanded === true}
              onExpandedChange={props.onExpandedChange}
            />
          ) : null}
          {props.onDismiss && props.dismissMode !== "swipe" ? (
            Platform.OS === "android" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Dismiss message`}
                onPress={props.onDismiss}
                className="items-center justify-center active:opacity-70"
                style={{ width: Math.max(48, 24 * scale), height: Math.max(48, 24 * scale) }}
              >
                <SymbolView name="xmark" size={24 * scale} tintColorClassName="accent-foreground" />
              </Pressable>
            ) : (
              <IconButton
                accessibilityLabel={gt`Dismiss message`}
                icon="xmark"
                onPress={props.onDismiss}
              />
            )
          ) : null}
        </View>
        {action && !inlineAction ? (
          <View
            className="mt-2 self-end"
            style={Platform.OS === "android" ? { marginTop: 8 - controlInset } : undefined}
          >
            {action}
          </View>
        ) : null}
      </View>
      {props.children ? (
        <ToastExpansion expanded={props.expanded === true}>{props.children}</ToastExpansion>
      ) : null}
    </GlassSurface>
  );
  return Platform.OS === "ios" ? (
    <View
      style={{
        borderRadius,
        boxShadow: [
          {
            offsetX: 0,
            offsetY: 0,
            blurRadius: 8,
            color: colorScheme === "dark" ? "rgba(0, 0, 0, 0.22)" : "rgba(0, 0, 0, 0.08)",
          },
        ],
      }}
    >
      {surface}
    </View>
  ) : (
    surface
  );
}

function Disclosure(props: {
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
}) {
  const gt = useGT();
  const { expanded } = props;
  const turn = useDerivedValue(() =>
    withTiming(expanded ? 1 : 0, expanded ? ENTER_TIMING : COLLAPSE_TIMING),
  );
  const chevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${turn.value * 180}deg` }],
  }));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Details`}
      accessibilityState={{ expanded }}
      hitSlop={4}
      onPress={() => props.onExpandedChange(!expanded)}
      className={cn(
        "items-center justify-center rounded-full bg-secondary active:opacity-70",
        Platform.OS === "ios" ? "size-10" : "size-12",
      )}
    >
      <Animated.View style={chevronStyle}>
        <SymbolView name="chevron.up" size={16} tintColorClassName="accent-secondary-foreground" />
      </Animated.View>
    </Pressable>
  );
}

const SWIPE_TIMING = { duration: 160, reduceMotion: ReduceMotion.System };
const ENTER_TIMING = {
  duration: MOBILE_MOTION.enter,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};
const TOAST_EXITING = FadeOut.duration(MOBILE_MOTION.exit).reduceMotion(ReduceMotion.System);
const COLLAPSE_TIMING = {
  duration: MOBILE_MOTION.exit,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

/**
 * Animates the clip's height every frame so the glass grows with it; a layout transition on the
 * content alone left the glass jumping to its final size. Content stays mounted until collapsed.
 */
function ToastExpansion(props: { readonly expanded: boolean; readonly children: ReactNode }) {
  const { expanded } = props;
  const [mounted, setMounted] = useState(expanded);
  if (expanded && !mounted) setMounted(true);
  const contentHeight = useSharedValue(0);
  const progress = useDerivedValue(() =>
    withTiming(expanded ? 1 : 0, expanded ? ENTER_TIMING : COLLAPSE_TIMING, (finished) => {
      if (finished && !expanded) runOnJS(setMounted)(false);
    }),
  );
  const clipStyle = useAnimatedStyle(() => ({
    height: contentHeight.value * progress.value,
    opacity: progress.value,
  }));
  if (!mounted) return null;
  return (
    <Animated.View style={[{ overflow: "hidden" }, clipStyle]}>
      {/* Absolute, so it lays out at its natural height inside the shorter clip. */}
      <View
        className={cn(
          "absolute inset-x-0 top-0",
          Platform.OS === "ios" ? "px-3 pt-1 pb-2" : "pt-3",
        )}
        onLayout={(event) => contentHeight.set(event.nativeEvent.layout.height)}
      >
        {props.children}
      </View>
    </Animated.View>
  );
}
function SwipeableToast(props: ToastProps & { readonly onDismiss: () => void }) {
  const gt = useGT();
  const [glassReady, setGlassReady] = useState(Platform.OS !== "ios");
  const finishEntering = useCallback(() => setGlassReady(true), []);
  // UIKit can skip glass on a moving host; remount the surface after entry so its blur installs.
  const toastEntering = (values: EntryAnimationsValues) => {
    "worklet";
    return {
      initialValues: { originY: values.targetOriginY + values.targetHeight + 12 },
      animations: { originY: withTiming(values.targetOriginY, ENTER_TIMING) },
      callback: (finished: boolean) => {
        if (finished) runOnJS(finishEntering)();
      },
    };
  };
  const { onDismiss } = props;
  const translation = useSharedValue(0);
  const width = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the Reanimated swipe translation animation on unmount
  useLayoutEffect(
    () => () => {
      cancelAnimation(translation);
    },
    [translation],
  );
  const gesture = usePanGesture({
    activeOffsetX: [-10, 10],
    failOffsetY: [-12, 12],
    onUpdate: (event) => {
      translation.set(event.translationX);
    },
    onDeactivate: (event) => {
      if (
        !event.canceled &&
        (Math.abs(event.translationX) > width.value * 0.25 ||
          (Math.abs(event.velocityX) > 800 && event.translationX * event.velocityX > 0))
      ) {
        const direction = Math.sign(event.translationX || event.velocityX);
        translation.set(
          withTiming(direction * (width.value + 24), SWIPE_TIMING, (finished) => {
            if (finished) runOnJS(onDismiss)();
          }),
        );
      } else {
        translation.set(withTiming(0, SWIPE_TIMING));
      }
    },
  });
  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translation.value }],
  }));
  return (
    <Animated.View
      className={Platform.OS === "android" ? "overflow-hidden" : undefined}
      pointerEvents="box-none"
      exiting={TOAST_EXITING}
      onAccessibilityEscape={onDismiss}
      onLayout={(event) => {
        width.set(event.nativeEvent.layout.width);
      }}
    >
      <GestureDetector gesture={gesture}>
        <Animated.View collapsable={false} entering={toastEntering} style={animatedStyle}>
          {Platform.OS === "android" ? (
            // Keep the dismiss target separate so TalkBack can also focus the action button.
            <View
              accessible
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              accessibilityLabel={props.message}
              accessibilityActions={[{ name: "dismiss", label: gt`Dismiss message` }]}
              onAccessibilityAction={({ nativeEvent }) => {
                if (nativeEvent.actionName === "dismiss") onDismiss();
              }}
              pointerEvents="none"
              style={StyleSheet.absoluteFill}
            />
          ) : null}
          <ToastContent {...props} glassReady={glassReady} />
        </Animated.View>
      </GestureDetector>
    </Animated.View>
  );
}

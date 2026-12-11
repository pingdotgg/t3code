import type { ComponentProps, ReactNode, Ref } from "react";
import { useCallback, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PressableProps,
  type StyleProp,
  type ViewInstance,
  type ViewStyle,
} from "react-native";

import Animated, { FadeIn, useReducedMotion } from "react-native-reanimated";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { cn } from "../lib/cn";
import { AppActivityIndicator } from "./ui/AppActivityIndicator";
import { AppText as Text } from "./ui/AppText";
import { SymbolView } from "./ui/AppSymbol";
import { SurfaceFrame } from "./ui/SurfaceFrame";
import { useAndroidControlSizing } from "./ui/useAndroidControlSizing";

const COMPOSER_TOOLBAR_GAP = 8;
const COMPOSER_TOOLBAR_FADE_WIDTH = 18;
const COMPOSER_TOOLBAR_SCROLL_EPSILON = 4;
const INLINE_CONTROL_LABEL_ENTERING = FadeIn.duration(160);
export function ComposerInlineControl(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityHint?: string;
  readonly accessibilityLabel?: string;
  readonly disabled?: boolean;
  readonly emphasized?: boolean;
  /** The control asks for a decision; it stays usable. */
  readonly tone?: "warning";
  readonly icon?: ComponentProps<typeof SymbolView>["name"];
  readonly renderIcon?: (size: number) => ReactNode;
  readonly label: string;
  readonly labelEllipsizeMode?: ComponentProps<typeof Text>["ellipsizeMode"];
  readonly suffix?: ReactNode;
  readonly suffixWidth?: number;
  /** Show only the icon and chevron; the label still names the control for accessibility. */
  readonly iconOnly?: boolean;
  readonly maxWidth?: ViewStyle["maxWidth"];
  readonly onPress?: () => void;
  readonly selected?: boolean;
  readonly static?: boolean;
  readonly chevronDirection?: "down" | "right";
  readonly showChevron?: boolean;
}) {
  const { scale, smallIconSize } = useAndroidControlSizing();
  const reducedMotion = useReducedMotion();
  // Keep the picker anchored to its parent while the editor changes height.
  const animatesLabel = props.iconOnly !== undefined;
  const iconSize = props.size === "large" ? 20 : smallIconSize;
  return (
    <Animated.View
      style={{
        maxWidth: props.maxWidth ?? 190,
        overflow: animatesLabel ? "hidden" : undefined,
      }}
    >
      <Pressable
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        accessibilityHint={props.accessibilityHint}
        accessibilityRole={props.static ? undefined : "button"}
        accessibilityState={
          props.static ? undefined : { disabled: props.disabled, selected: props.selected }
        }
        className={cn(
          "h-[44px] flex-row items-center gap-2 rounded-xl active:bg-subtle",
          props.iconOnly && props.showChevron === false
            ? "min-w-[40px] justify-center px-2.5"
            : "px-2",
        )}
        disabled={props.disabled || props.static}
        onPress={props.onPress}
        style={{ opacity: props.disabled ? 0.45 : 1 }}
      >
        {props.renderIcon ? (
          <View
            className="size-4 shrink-0 items-center justify-center"
            style={{ width: iconSize, height: iconSize }}
          >
            {props.renderIcon(iconSize)}
          </View>
        ) : props.icon ? (
          <SymbolView
            name={props.icon}
            size={iconSize}
            tintColorClassName={
              props.tone === "warning"
                ? "accent-warning-foreground"
                : props.emphasized || props.selected
                  ? "accent-icon"
                  : "accent-icon-muted"
            }
            type="monochrome"
          />
        ) : null}
        {props.iconOnly ? null : (
          <Animated.View
            className="shrink"
            entering={animatesLabel && !reducedMotion ? INLINE_CONTROL_LABEL_ENTERING : undefined}
          >
            <Text
              className={cn(
                props.size === "large" ? "text-base font-t3-medium" : "text-sm font-t3-medium",
                props.tone === "warning"
                  ? "text-warning-foreground"
                  : props.emphasized || props.selected
                    ? "text-foreground"
                    : "text-foreground-muted",
              )}
              numberOfLines={1}
              ellipsizeMode={props.labelEllipsizeMode}
            >
              {props.label}
            </Text>
          </Animated.View>
        )}
        {!props.iconOnly && props.suffix ? (
          <View
            className={cn("min-w-0", props.suffixWidth === undefined ? "shrink" : "shrink-0")}
            style={{ width: props.suffixWidth }}
          >
            {props.suffix}
          </View>
        ) : null}
        {props.showChevron === false ? null : (
          <SymbolView
            name={props.chevronDirection === "right" ? "chevron.right" : "chevron.down"}
            size={Math.round((props.size === "large" ? 12 : 10) * scale)}
            tintColorClassName={
              props.emphasized || props.selected ? "accent-icon" : "accent-icon-muted"
            }
            type="monochrome"
          />
        )}
      </Pressable>
    </Animated.View>
  );
}

export function ComposerToolbarRow(props: {
  readonly children: ReactNode;
  readonly paddingBottom?: number;
  readonly paddingHorizontal?: number;
  readonly paddingTop?: number;
  readonly style?: StyleProp<ViewStyle>;
}) {
  return (
    <View
      className="flex-row items-center gap-1.5"
      style={[
        {
          paddingBottom: props.paddingBottom ?? 8,
          paddingHorizontal: props.paddingHorizontal ?? 6,
          paddingTop: props.paddingTop ?? 8,
        },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

export function ComposerToolbarScroller(props: {
  readonly children: ReactNode;
  readonly align?: "start" | "end";
  readonly fadeOpaque?: string;
  readonly fadeTransparent?: string;
  readonly fadeSurface?: "card" | "sheet";
  readonly contentPaddingRight?: number;
}) {
  const metricsRef = useRef({
    contentWidth: 0,
    offsetX: 0,
    viewportWidth: 0,
    showLeftFade: false,
    showRightFade: false,
  });
  const [scrollEdges, setScrollEdges] = useState({
    showLeftFade: false,
    showRightFade: false,
  });

  const updateScrollEdges = useCallback(() => {
    const metrics = metricsRef.current;
    const maxOffset = Math.max(0, metrics.contentWidth - metrics.viewportWidth);
    const showLeftFade = metrics.offsetX > COMPOSER_TOOLBAR_SCROLL_EPSILON;
    const showRightFade = metrics.offsetX < maxOffset - COMPOSER_TOOLBAR_SCROLL_EPSILON;
    if (metrics.showLeftFade === showLeftFade && metrics.showRightFade === showRightFade) {
      return;
    }
    metrics.showLeftFade = showLeftFade;
    metrics.showRightFade = showRightFade;
    setScrollEdges({ showLeftFade, showRightFade });
  }, []);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const viewportWidth = event.nativeEvent.layout.width;
      if (metricsRef.current.viewportWidth === viewportWidth) return;
      metricsRef.current.viewportWidth = viewportWidth;
      updateScrollEdges();
    },
    [updateScrollEdges],
  );

  const handleContentSizeChange = useCallback(
    (contentWidth: number) => {
      if (metricsRef.current.contentWidth === contentWidth) return;
      metricsRef.current.contentWidth = contentWidth;
      updateScrollEdges();
    },
    [updateScrollEdges],
  );

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offsetX = event.nativeEvent.contentOffset.x;
      if (Math.abs(metricsRef.current.offsetX - offsetX) < 1) return;
      metricsRef.current.offsetX = offsetX;
      updateScrollEdges();
    },
    [updateScrollEdges],
  );

  return (
    <View className="relative min-w-0 flex-1">
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="always"
        onContentSizeChange={handleContentSizeChange}
        onLayout={handleLayout}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{
          alignItems: "center",
          flexGrow: props.align === "end" ? 1 : undefined,
          justifyContent: props.align === "end" ? "flex-end" : undefined,
          gap: COMPOSER_TOOLBAR_GAP,
          paddingLeft: 0,
          paddingRight: props.contentPaddingRight ?? 1,
        }}
      >
        {props.children}
      </ScrollView>
      {scrollEdges.showLeftFade ? (
        <View
          className={cn(
            "absolute inset-y-0 left-0",
            props.fadeOpaque === undefined && "bg-linear-to-r to-transparent",
            props.fadeOpaque === undefined &&
              (props.fadeSurface === "sheet" ? "from-sheet" : "from-card"),
          )}
          pointerEvents="none"
          style={{
            width: COMPOSER_TOOLBAR_FADE_WIDTH,
            experimental_backgroundImage:
              props.fadeOpaque === undefined
                ? undefined
                : `linear-gradient(to right, ${props.fadeOpaque} 0%, ${props.fadeTransparent ?? "transparent"} 100%)`,
          }}
        />
      ) : null}
      {scrollEdges.showRightFade ? (
        <View
          className={cn(
            "absolute inset-y-0 right-0",
            props.fadeOpaque === undefined && "bg-linear-to-r from-transparent",
            props.fadeOpaque === undefined &&
              (props.fadeSurface === "sheet" ? "to-sheet" : "to-card"),
          )}
          pointerEvents="none"
          style={{
            width: COMPOSER_TOOLBAR_FADE_WIDTH,
            experimental_backgroundImage:
              props.fadeOpaque === undefined
                ? undefined
                : `linear-gradient(to right, ${props.fadeTransparent ?? "transparent"} 0%, ${props.fadeOpaque} 100%)`,
          }}
        />
      ) : null}
    </View>
  );
}

/**
 * Web-matching unified mic + send/stop capsule. Holds the quiet mic slot beside the primary
 * send, resume, or red stop slot inside one surface-styled pill.
 */
export function ComposerSendPill(props: {
  readonly size?: "regular" | "large";
  readonly children: ReactNode;
}) {
  const { scale } = useAndroidControlSizing();
  const { pill } = useAppearancePreferences().surfaceTokens;
  const pillHeight = Math.round((props.size === "large" ? 42 : 34) * scale);
  return (
    <View
      className="h-[44px] shrink-0 justify-center"
      style={{ paddingRight: props.size === "large" ? 4 : 6 }}
    >
      <SurfaceFrame
        tokens={pill.surface}
        borderRadius={pillHeight / 2}
        contentStyle={{ flexDirection: "row", alignItems: "center", height: pillHeight }}
      >
        {props.children}
      </SurfaceFrame>
    </View>
  );
}

/** One interactive slot inside ComposerSendPill (quiet mic, send/resume icon, or red stop square). */
export function ComposerSendPillSlot({
  ref,
  ...props
}: {
  readonly ref?: Ref<ViewInstance>;
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly kind: "mic" | "action" | "stop";
  readonly icon?: ComponentProps<typeof SymbolView>["name"];
  readonly onPress: () => void;
  readonly onLongPress?: PressableProps["onLongPress"];
  readonly onTouchStart?: PressableProps["onTouchStart"];
}) {
  const { scale, smallIconSize } = useAndroidControlSizing();
  const { pill } = useAppearancePreferences().surfaceTokens;
  const large = props.size === "large";
  const pillHeight = Math.round((large ? 42 : 34) * scale);
  const slotWidth = Math.round((large ? 40 : 34) * scale);
  const stopSquareSize = Math.round((large ? 13 : 11) * scale);
  const fadeIcon = props.disabled === true && props.kind !== "stop";
  const iconSize =
    props.kind === "mic"
      ? Math.round((large ? 19 : 16) * scale)
      : large
        ? Math.round(19 * scale)
        : smallIconSize;

  return (
    <Pressable
      ref={ref}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
      onPress={props.disabled ? undefined : props.onPress}
      onLongPress={props.onLongPress}
      onTouchStart={props.onTouchStart}
      style={({ pressed }) => ({
        width: slotWidth,
        height: pillHeight,
        borderRadius: pillHeight / 2,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed && !props.disabled ? pill.activeSlotBackground : "transparent",
      })}
    >
      {props.busy ? (
        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      ) : props.kind === "stop" ? (
        <View
          style={{
            width: stopSquareSize,
            height: stopSquareSize,
            borderRadius: 2.5,
            backgroundColor: pill.stopColor,
            opacity: props.disabled ? 0.45 : 1,
          }}
        />
      ) : props.icon ? (
        <View
          style={fadeIcon ? { opacity: 0.58 } : undefined}
          needsOffscreenAlphaCompositing={fadeIcon}
        >
          <SymbolView
            name={props.icon}
            size={iconSize}
            weight={props.kind === "mic" ? "regular" : "semibold"}
            tintColor={props.kind === "mic" ? pill.iconColor : pill.foregroundColor}
            type="monochrome"
          />
        </View>
      ) : null}
    </Pressable>
  );
}

export function ComposerToolbarButton(props: {
  readonly icon?: ComponentProps<typeof SymbolView>["name"];
  readonly iconNode?: ReactNode;
  readonly label?: string;
  readonly accessibilityLabel?: string;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly maxWidth?: number;
  readonly minWidth?: number;
  readonly onPress?: () => void;
  readonly showChevron?: boolean;
  readonly textTransform?: "none" | "uppercase";
  readonly variant?: "default" | "primary" | "danger";
  readonly className?: string;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const variant = props.variant ?? "default";
  const isCircle = !props.label && props.showChevron === false;
  const iconTintClassName =
    variant === "primary"
      ? props.disabled
        ? "accent-icon-subtle"
        : "accent-primary-foreground"
      : variant === "danger"
        ? "accent-danger-foreground"
        : "accent-icon";

  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityRole="button"
      accessibilityState={props.active === undefined ? undefined : { selected: props.active }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "h-[44px] max-w-[172px] flex-row items-center justify-center rounded-full border active:opacity-70 android:h-[48px]",
        variant === "primary" && "shadow-lg shadow-adaptive-black-a10-a25 disabled:shadow-none",
        isCircle ? "w-[44px] android:w-[48px]" : "gap-2 px-3.5 android:min-w-[48px]",
        variant === "primary"
          ? props.disabled
            ? "bg-subtle-strong"
            : "bg-primary"
          : variant === "danger"
            ? "bg-danger"
            : props.active
              ? "bg-primary"
              : "bg-subtle",
        variant === "default"
          ? props.active
            ? "border-primary"
            : "border-border-subtle"
          : variant === "danger"
            ? "border-danger-border"
            : props.disabled
              ? "border-border-subtle"
              : "border-primary-foreground/20",
        props.className,
      )}
      style={({ pressed }) => [
        {
          maxWidth: props.maxWidth,
          minWidth:
            Platform.OS === "android" && props.minWidth !== undefined
              ? Math.max(48, props.minWidth)
              : props.minWidth,
          opacity: props.disabled ? 0.55 : pressed ? 0.72 : 1,
        },
        props.style,
      ]}
    >
      {props.iconNode ? (
        <View className="h-4 w-4 items-center justify-center">{props.iconNode}</View>
      ) : props.icon ? (
        <SymbolView
          name={props.icon}
          size={16}
          tintColorClassName={iconTintClassName}
          type="monochrome"
        />
      ) : null}
      {props.label ? (
        <Text
          className={cn(
            "shrink text-center text-sm font-t3-bold",
            variant === "primary"
              ? props.disabled
                ? "text-foreground-muted"
                : "text-primary-foreground"
              : props.active
                ? "text-primary-foreground"
                : "text-foreground",
          )}
          ellipsizeMode="tail"
          numberOfLines={1}
          style={{ textTransform: props.textTransform ?? "none" }}
        >
          {props.label}
        </Text>
      ) : null}
      {props.showChevron === false ? null : (
        <SymbolView
          name="chevron.down"
          size={11}
          tintColorClassName={iconTintClassName}
          type="monochrome"
        />
      )}
    </Pressable>
  );
}

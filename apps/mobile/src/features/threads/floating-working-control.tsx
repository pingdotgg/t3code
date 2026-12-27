import type { SubagentPillSegment } from "@t3tools/client-runtime/state/thread-subagents";
import { GlassContainer, GlassView } from "expo-glass-effect";
import { useGT, plural, part } from "gt-react-native";
import { Fragment, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { type LayoutChangeEvent, Pressable, useWindowDimensions, View } from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  ReduceMotion,
  type SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { withUniwind } from "uniwind";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ControlPill } from "../../components/ui/ControlPill";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { BrowserPreviewButton } from "../browser/browser-preview-button";
import { DevicePreviewButton } from "../devices/device-preview-button";
import type { FloatingStatusAction, FloatingWorkingStatus } from "./floating-working-status";
import { ShimmeringWorkContent } from "./thread-work-log";

const CONTROL_HEIGHT = 44;
const CONTROL_GAP = 10;
const COMPOSER_CAPSULE_INSET = 6;
const GLASS_MERGE_SPACING = 12;
const CONTROL_ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const CONTROL_EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);
const CONTROL_TIMING = {
  duration: 240,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
} as const;
const SCROLL_BUTTON_WIDTH = 44;
const CONTROL_ROW_GAP = 16;
const CONTROL_SEPARATION = (CONTROL_ROW_GAP + SCROLL_BUTTON_WIDTH) / 2;
const LABEL_ENTERING = FadeIn.duration(160).delay(80).reduceMotion(ReduceMotion.System);
const LABEL_EXITING = FadeOut.duration(100).reduceMotion(ReduceMotion.System);

// Expo reapplies glass after layout or reattachment, restoring material UIKit can lose behind visible labels.
const UniwindGlassView = withUniwind(GlassView, {
  style: { fromClassName: "className" },
});
const UniwindGlassContainer = withUniwind(GlassContainer, {
  style: { fromClassName: "className" },
});
const AnimatedGlassView = Animated.createAnimatedComponent(UniwindGlassView);

// Segment widths feed back into labelWidth; ignore sub-point changes to avoid rounding-driven ellipsis loops.
function settleWidth(next: number) {
  return (current: number) => (Math.abs(current - next) < 1 ? current : next);
}

const CONTROL_OVERLAY_OFFSET = CONTROL_HEIGHT + CONTROL_GAP - COMPOSER_CAPSULE_INSET;
export const FLOATING_WORKING_CONTROL_COVERAGE = CONTROL_OVERLAY_OFFSET + CONTROL_GAP;
/** How far the message navigation moves up to clear the status capsule. */
export const MESSAGE_NAVIGATION_ROW_HEIGHT = CONTROL_HEIGHT + 8;

/** Where the reader is among their own messages, for the message navigation pill. */
export interface OwnMessagePosition {
  readonly threadKey: string;
  readonly current: number;
  readonly total: number;
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
}

/** Moves the thread feed between the user's own messages. */
export interface OwnMessageNavigation {
  readonly jump: (direction: "previous" | "next") => void;
  readonly openPicker: () => void;
}

export function FloatingWorkingControl(props: {
  /** Null without messages of the user's own; only the scroll-to-end button shows then. */
  readonly ownMessagePosition: OwnMessagePosition | null;
  readonly ownMessageNavigationRef: RefObject<OwnMessageNavigation | null>;
  readonly colorScheme: "light" | "dark";
  readonly status: FloatingWorkingStatus | null;
  readonly extensionStatus?: { readonly label: string; readonly onPress: () => void } | null;
  readonly devicePreview: { readonly count: number; readonly onPress: () => void } | null;
  readonly browserPreview: { readonly count: number; readonly onPress: () => void } | null;
  readonly showScrollToEnd: boolean;
  readonly onScrollToEnd: () => void;
  readonly agents: SubagentPillSegment | null;
  readonly onOpenAgents: () => void;
  readonly queuedCount: number;
  readonly onOpenQueue: () => void;
  readonly lift?: SharedValue<number>;
}) {
  const gt = useGT();
  const { width: windowWidth } = useWindowDimensions();
  const reducedMotion = useReducedMotion();
  const [overlayWidth, setOverlayWidth] = useState(windowWidth);
  const [queueWidth, setQueueWidth] = useState(0);
  const [actionWidth, setActionWidth] = useState(0);
  const [extensionWidth, setExtensionWidth] = useState(0);
  const extensionStatus = props.extensionStatus ?? null;
  const extensionOnly = props.status?.kind === "extension";
  const useGlass = NATIVE_LIQUID_GLASS_SUPPORTED && !extensionOnly;
  const actions: ReadonlyArray<FloatingStatusAction> =
    props.status?.kind === "goal"
      ? props.status.actions
      : props.status?.kind === "stop" && props.status.action !== null
        ? [props.status.action]
        : [];
  const [agentsWidth, setAgentsWidth] = useState(0);
  const hasQueue = props.queuedCount > 0;
  const hasPreview = props.devicePreview !== null || props.browserPreview !== null;
  const [previewWidth, setPreviewWidth] = useState(0);
  const agents = props.agents;
  // The message navigation has its own scroll-to-end action and never shares the status row.
  const showScrollButton = props.showScrollToEnd && props.ownMessagePosition === null;
  const hasAgents = agents !== null;
  // Only reserve the scroll button's slot while it is visible; otherwise match the composer's side inset.
  const reservedWidth = showScrollButton ? SCROLL_BUTTON_WIDTH + CONTROL_ROW_GAP + 24 : 24;
  const availableLabelWidth = Math.max(
    0,
    Math.min(overlayWidth, windowWidth) -
      reservedWidth -
      (actions.length > 0 ? actionWidth : 0) -
      (hasQueue ? queueWidth : 0) -
      (hasAgents ? agentsWidth : 0) -
      (hasPreview ? previewWidth : 0),
  );
  const labelWidth = Math.max(
    0,
    availableLabelWidth - (extensionStatus === null ? 0 : extensionWidth),
  );
  const separationProgress = useSharedValue(showScrollButton ? 1 : 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the Reanimated separation value when scroll-to-end visibility changes
  useEffect(() => {
    separationProgress.set(withTiming(showScrollButton ? 1 : 0, CONTROL_TIMING));
  }, [showScrollButton, separationProgress]);

  const lift = props.lift;
  const liftStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -(lift?.value ?? 0) }],
  }));
  const arrowTransformStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -CONTROL_SEPARATION * (1 - separationProgress.value) }],
  }));
  const arrowContentStyle = useAnimatedStyle(() => ({
    opacity: separationProgress.value,
  }));

  // Animate an in-flow sizer for native glass layout. Measure labels at fixed width to avoid repeated animation retargeting.
  const capsuleWidth = useSharedValue<number | null>(null);
  const measuredWidthRef = useRef<number | null>(null);
  const handleLabelLayout = (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width === measuredWidthRef.current) {
      return;
    }
    const first = measuredWidthRef.current === null;
    measuredWidthRef.current = width;
    capsuleWidth.set(first ? width : withTiming(width, CONTROL_TIMING));
  };
  const hasStatus = props.status !== null;
  const hasCapsule = hasStatus || hasQueue || hasAgents || hasPreview;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the Reanimated capsule width value and measured width when the status goes away
  useEffect(() => {
    if (!hasStatus) {
      measuredWidthRef.current = null;
      capsuleWidth.set(null);
    }
  }, [capsuleWidth, hasStatus]);
  const capsuleStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: CONTROL_SEPARATION * (1 - separationProgress.value) }],
  }));
  const capsuleSizerStyle = useAnimatedStyle(() => ({
    width: capsuleWidth.value ?? 0,
  }));

  // Pressing "Scroll to end" hides it, so it must act on release, not press-in: React Native's
  // responder stays on a view removed mid-touch, and the next tap (often Send) is lost.
  if (!hasCapsule && !props.showScrollToEnd) {
    return null;
  }

  const previewCompact =
    hasStatus ||
    hasAgents ||
    hasQueue ||
    (props.devicePreview !== null && props.browserPreview !== null);
  const statusInteractive =
    props.status?.kind === "connection" ||
    props.status?.kind === "extension" ||
    props.status?.kind === "child-input" ||
    props.status?.kind === "goal";
  const capsuleInteractive =
    statusInteractive ||
    extensionStatus !== null ||
    actions.length > 0 ||
    hasQueue ||
    hasAgents ||
    hasPreview;
  const statusContent =
    props.status !== null ? (
      <View
        pointerEvents={statusInteractive ? "box-none" : "none"}
        className="h-11 items-center justify-center overflow-hidden"
      >
        <Animated.View className="h-11" style={capsuleSizerStyle} />
        <View
          pointerEvents={statusInteractive ? "box-none" : "none"}
          className="absolute h-11 items-center justify-center"
          style={{ width: labelWidth }}
        >
          <FloatingStatusLabel
            key={
              props.status.kind === "extension"
                ? props.status.kind
                : `${props.status.kind}:${props.status.label}`
            }
            status={props.status}
            onLayout={handleLabelLayout}
          />
        </View>
      </View>
    ) : null;

  const capsuleContent = (
    <View className="flex-row items-center">
      {statusContent}
      {extensionStatus !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={extensionStatus.label}
          accessibilityHint={gt`Shows the full Pi status`}
          onPress={extensionStatus.onPress}
          onLayout={(event) => setExtensionWidth(settleWidth(event.nativeEvent.layout.width))}
          style={{ maxWidth: availableLabelWidth * 0.5 }}
          className="h-11 flex-row items-center px-3 active:opacity-70"
        >
          {hasStatus ? <View className="absolute left-0 h-4 w-px bg-border" /> : null}
          <Text className="shrink font-t3-medium text-xs text-foreground" numberOfLines={1}>
            {extensionStatus.label}
          </Text>
        </Pressable>
      ) : null}
      {actions.length > 0 ? (
        <View
          onLayout={(event) => setActionWidth(settleWidth(event.nativeEvent.layout.width))}
          className="h-11 flex-row items-center"
        >
          {actions.map((action) => (
            <Fragment key={action.label}>
              <View className="h-4 w-px bg-border" />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={action.accessibilityLabel}
                accessibilityState={{ disabled: action.disabled }}
                disabled={action.disabled}
                onPress={action.onPress}
                className={`h-11 items-center justify-center px-3 active:opacity-70 ${action.disabled ? "opacity-50" : ""}`}
              >
                <Text className="font-t3-medium text-xs text-foreground" numberOfLines={1}>
                  {action.label}
                </Text>
              </Pressable>
            </Fragment>
          ))}
        </View>
      ) : null}
      {hasPreview ? (
        <View
          className="h-11 flex-row items-center"
          onLayout={(event) => setPreviewWidth(settleWidth(event.nativeEvent.layout.width))}
        >
          {hasStatus ? <View className="h-4 w-px bg-border" /> : null}
          {props.devicePreview !== null ? (
            <DevicePreviewButton {...props.devicePreview} compact={previewCompact} />
          ) : null}
          {props.browserPreview !== null ? (
            <BrowserPreviewButton {...props.browserPreview} compact={previewCompact} />
          ) : null}
        </View>
      ) : null}
      {agents !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open agents, ${{ agents: agents.accessibilityLabel }}`}
          accessibilityHint={gt`Opens this turn's subagents`}
          onPress={props.onOpenAgents}
          onLayout={(event) => setAgentsWidth(settleWidth(event.nativeEvent.layout.width))}
          className="h-11 flex-row items-center gap-1.5 px-3 active:opacity-70"
        >
          {hasStatus || hasPreview ? <View className="absolute left-0 h-4 w-px bg-border" /> : null}
          <SymbolView name="person.2" size={13} tintColorClassName="accent-foreground" />
          <Text className="font-t3-medium text-xs tabular-nums" numberOfLines={1}>
            {agents.label}
          </Text>
        </Pressable>
      ) : null}
      {hasQueue ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`${plural(
            { count: props.queuedCount },
            {
              one: part`Open queue, ${{ count: props.queuedCount }} message`,
              other: part`Open queue, ${{ count: props.queuedCount }} messages`,
            },
          )}`}
          accessibilityHint={gt`Opens queued messages to send now, edit, or remove`}
          onPress={props.onOpenQueue}
          onLayout={(event) => setQueueWidth(settleWidth(event.nativeEvent.layout.width))}
          style={{ maxWidth: Math.min(overlayWidth, windowWidth) * 0.45 }}
          className="h-11 flex-row items-center gap-2 px-3 active:opacity-70"
        >
          {hasStatus || hasPreview || hasAgents ? (
            <View className="absolute left-0 h-4 w-px bg-border" />
          ) : null}
          <SymbolView name="list.number" size={13} tintColorClassName="accent-foreground" />
          <Text className="shrink font-t3-medium text-xs tabular-nums" numberOfLines={1}>
            {gt`${plural(
              { count: props.queuedCount },
              {
                other: part`${{ count: props.queuedCount }} queued`,
              },
            )}`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );

  return (
    <Animated.View
      pointerEvents="box-none"
      className="absolute left-0 right-0 z-20 items-center"
      style={[
        {
          top: -CONTROL_OVERLAY_OFFSET - MESSAGE_NAVIGATION_ROW_HEIGHT,
          paddingTop: MESSAGE_NAVIGATION_ROW_HEIGHT,
          minHeight: MESSAGE_NAVIGATION_ROW_HEIGHT + CONTROL_HEIGHT,
        },
        liftStyle,
      ]}
      onLayout={(event) => setOverlayWidth(event.nativeEvent.layout.width)}
      entering={useGlass || extensionOnly || reducedMotion ? undefined : CONTROL_ENTERING}
      exiting={useGlass || extensionOnly || reducedMotion ? undefined : CONTROL_EXITING}
    >
      {hasCapsule && useGlass ? (
        <UniwindGlassContainer
          spacing={GLASS_MERGE_SPACING}
          pointerEvents="box-none"
          className="flex-row items-center gap-4"
        >
          {/* No overflow-hidden on interactive GlassView: clipsToBounds clips UIKit's interactive glass highlight inside the expanding rim. */}
          <AnimatedGlassView
            colorScheme={props.colorScheme}
            glassEffectStyle="regular"
            isInteractive={capsuleInteractive}
            pointerEvents={capsuleInteractive ? "box-none" : "none"}
            className="h-11 items-center justify-center rounded-full"
            style={capsuleStyle}
          >
            {capsuleContent}
          </AnimatedGlassView>

          <AnimatedGlassView
            colorScheme={props.colorScheme}
            glassEffectStyle={{ style: showScrollButton ? "regular" : "none", animate: true }}
            isInteractive
            pointerEvents={showScrollButton ? "auto" : "none"}
            accessibilityElementsHidden={!showScrollButton}
            importantForAccessibility={showScrollButton ? "auto" : "no-hide-descendants"}
            className="h-11 w-11 items-center justify-center rounded-full"
            style={arrowTransformStyle}
          >
            <Animated.View style={arrowContentStyle}>
              <ScrollToEndButton disabled={!showScrollButton} onPress={props.onScrollToEnd} />
            </Animated.View>
          </AnimatedGlassView>
        </UniwindGlassContainer>
      ) : hasCapsule ? (
        <View pointerEvents="box-none" className="flex-row items-center gap-4">
          <Animated.View
            pointerEvents={capsuleInteractive ? "box-none" : "none"}
            className="h-11 items-center justify-center overflow-hidden rounded-full border border-border bg-glass-fallback shadow-md shadow-black/10"
            style={capsuleStyle}
          >
            {capsuleContent}
          </Animated.View>

          <Animated.View
            pointerEvents={showScrollButton ? "auto" : "none"}
            accessibilityElementsHidden={!showScrollButton}
            importantForAccessibility={showScrollButton ? "auto" : "no-hide-descendants"}
            style={[arrowTransformStyle, arrowContentStyle]}
          >
            <ControlPill
              accessibilityLabel={gt`Scroll to end`}
              className="h-11 w-11 android:h-11 android:w-11 border border-border bg-glass-fallback shadow-md shadow-black/10"
              disabled={!showScrollButton}
              icon={{ ios: "chevron.down", android: "keyboard_arrow_down" }}
              onPress={props.onScrollToEnd}
            />
          </Animated.View>
        </View>
      ) : !showScrollButton ? null : NATIVE_LIQUID_GLASS_SUPPORTED ? (
        <UniwindGlassView
          colorScheme={props.colorScheme}
          glassEffectStyle="regular"
          isInteractive
          className="h-11 w-11 items-center justify-center rounded-full"
        >
          <ScrollToEndButton onPress={props.onScrollToEnd} />
        </UniwindGlassView>
      ) : (
        <ControlPill
          accessibilityLabel={gt`Scroll to end`}
          className="h-11 w-11 android:h-11 android:w-11 border border-border bg-glass-fallback shadow-md shadow-black/10"
          icon={{ ios: "chevron.down", android: "keyboard_arrow_down" }}
          onPress={props.onScrollToEnd}
        />
      )}
      {props.showScrollToEnd && props.ownMessagePosition !== null ? (
        <MessageNavigationPill
          colorScheme={props.colorScheme}
          position={props.ownMessagePosition}
          navigationRef={props.ownMessageNavigationRef}
          aboveStatus={hasCapsule}
          onScrollToEnd={props.onScrollToEnd}
        />
      ) : null}
    </Animated.View>
  );
}

/** Previous, next, the message picker and scroll to end, centered over the feed. */
function MessageNavigationPill(props: {
  readonly colorScheme: "light" | "dark";
  readonly position: OwnMessagePosition;
  readonly navigationRef: RefObject<OwnMessageNavigation | null>;
  readonly aboveStatus: boolean;
  readonly onScrollToEnd: () => void;
}) {
  const gt = useGT();
  const { aboveStatus, position } = props;
  const rowStyle = useAnimatedStyle(
    () => ({
      transform: [
        {
          translateY: withTiming(aboveStatus ? -MESSAGE_NAVIGATION_ROW_HEIGHT : 0, CONTROL_TIMING),
        },
      ],
    }),
    [aboveStatus],
  );
  const openPicker = () => props.navigationRef.current?.openPicker();
  const counter = `${position.current}/${position.total}`;
  const content = (
    <>
      <MessageNavigationButton
        accessibilityLabel={gt`Previous turn`}
        icon="arrow.up"
        disabled={!position.hasPrevious}
        onPress={() => props.navigationRef.current?.jump("previous")}
        onOpenPicker={openPicker}
      />
      <MessageNavigationButton
        accessibilityLabel={gt`Next turn`}
        icon="arrow.down"
        disabled={!position.hasNext}
        onPress={() => props.navigationRef.current?.jump("next")}
        onOpenPicker={openPicker}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Your messages`}
        accessibilityValue={{ text: counter }}
        onPress={openPicker}
        className="h-11 min-w-11 items-center justify-center px-2 active:opacity-70"
      >
        {/* Holds the widest count, so the arrows stay under the finger while it changes. */}
        <Text className="font-t3-medium text-xs tabular-nums opacity-0" numberOfLines={1}>
          {`${position.total}/${position.total}`}
        </Text>
        <Text className="absolute font-t3-medium text-xs tabular-nums" numberOfLines={1}>
          {counter}
        </Text>
      </Pressable>
      <MessageNavigationButton
        accessibilityLabel={gt`Scroll to end`}
        icon="arrow.down.to.line"
        onPress={props.onScrollToEnd}
      />
    </>
  );
  return (
    <Animated.View
      pointerEvents="box-none"
      className="absolute bottom-0 left-0 right-0 items-center"
      style={rowStyle}
      // Glass loses its material under an animated opacity; alone, the whole control fades instead.
      entering={NATIVE_LIQUID_GLASS_SUPPORTED || !aboveStatus ? undefined : CONTROL_ENTERING}
      exiting={NATIVE_LIQUID_GLASS_SUPPORTED || !aboveStatus ? undefined : CONTROL_EXITING}
    >
      {NATIVE_LIQUID_GLASS_SUPPORTED ? (
        <UniwindGlassView
          colorScheme={props.colorScheme}
          glassEffectStyle="regular"
          isInteractive
          className="h-11 flex-row items-center rounded-full"
        >
          {content}
        </UniwindGlassView>
      ) : (
        <View className="h-11 flex-row items-center rounded-full border border-border bg-glass-fallback shadow-md shadow-black/10">
          {content}
        </View>
      )}
    </Animated.View>
  );
}

function MessageNavigationButton(props: {
  readonly accessibilityLabel: string;
  readonly icon: "arrow.up" | "arrow.down" | "arrow.down.to.line";
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly onOpenPicker?: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ disabled: props.disabled }}
      accessibilityActions={
        props.onOpenPicker ? [{ name: "longpress", label: gt`Your messages` }] : undefined
      }
      onAccessibilityAction={props.onOpenPicker}
      disabled={props.disabled}
      onPress={props.onPress}
      onLongPress={props.onOpenPicker}
      className={`h-11 w-11 items-center justify-center active:opacity-70 ${props.disabled ? "opacity-30" : ""}`}
    >
      <SymbolView name={props.icon} size={17} tintColorClassName="accent-foreground" />
    </Pressable>
  );
}

function FloatingStatusLabel(props: {
  readonly status: FloatingWorkingStatus;
  readonly onLayout: (event: LayoutChangeEvent) => void;
}) {
  const gt = useGT();
  if (props.status.kind === "extension") {
    return (
      <StatusLabelRow
        accessibilityLabel={props.status.label}
        accessibilityRole="button"
        onPress={props.status.onPress}
        onLayout={props.onLayout}
        className="gap-1.5"
        animated={false}
      >
        <Text className="shrink font-t3-medium text-xs text-foreground" numberOfLines={1}>
          {props.status.label}
        </Text>
        <SymbolView name="chevron.down" size={10} tintColorClassName="accent-foreground" />
      </StatusLabelRow>
    );
  }
  if (props.status.kind === "child-input") {
    return (
      <StatusLabelRow
        key="child-input"
        accessibilityLabel={props.status.accessibilityLabel}
        accessibilityRole="button"
        className="gap-2"
        onLayout={props.onLayout}
        onPress={props.status.onPress}
      >
        <SymbolView name="text.bubble" size={13} tintColorClassName="accent-foreground" />
        <Text className="shrink font-t3-medium text-xs text-foreground" numberOfLines={1}>
          {props.status.label}
        </Text>
      </StatusLabelRow>
    );
  }
  if (props.status.kind === "connection") {
    return (
      <StatusLabelRow
        key="connection"
        accessibilityLabel={props.status.label}
        accessibilityRole="button"
        className="gap-2"
        onLayout={props.onLayout}
        onPress={props.status.onPress}
      >
        <View className="h-2 w-2 rounded-full bg-red-500" />
        <Text
          className="max-w-[260px] shrink font-t3-medium text-xs text-foreground"
          numberOfLines={1}
        >
          {props.status.label}
        </Text>
      </StatusLabelRow>
    );
  }
  if (props.status.kind === "stop") {
    return (
      <StatusLabelRow
        key="stop"
        accessibilityLabel={props.status.label}
        className="gap-2"
        onLayout={props.onLayout}
      >
        {props.status.unresponsive ? (
          <SymbolView
            name="exclamationmark.triangle"
            size={13}
            tintColorClassName="accent-warning-foreground"
            type="monochrome"
          />
        ) : (
          <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
        )}
        <Text className="shrink font-t3-medium text-xs text-foreground" numberOfLines={1}>
          {props.status.label}
        </Text>
      </StatusLabelRow>
    );
  }
  if (props.status.kind === "goal") {
    const inlineObjective = props.status.objective.replace(/\s+/gu, " ").trim();
    return (
      <StatusLabelRow
        key="goal"
        accessibilityLabel={props.status.accessibilityLabel}
        accessibilityHint={gt`Shows the goal objective and usage`}
        accessibilityRole="button"
        className="gap-2"
        onLayout={props.onLayout}
        onPress={props.status.onPress}
      >
        <SymbolView
          name="target"
          size={13}
          tintColorClassName="accent-foreground"
          type="monochrome"
        />
        <Text
          className="shrink font-t3-medium text-xs text-foreground tabular-nums"
          numberOfLines={1}
        >
          {props.status.label}
          {props.status.usage !== null ? (
            <Text className="font-t3-medium text-xs text-foreground-muted">
              {` · ${props.status.usage}`}
            </Text>
          ) : null}
          {inlineObjective.length > 0 ? (
            <Text className="font-t3-regular text-xs text-foreground-muted">
              {` · ${inlineObjective}`}
            </Text>
          ) : null}
        </Text>
      </StatusLabelRow>
    );
  }
  return (
    <StatusLabelRow
      key="preparing"
      accessibilityLabel={props.status.label}
      className="gap-1.5"
      onLayout={props.onLayout}
    >
      <SymbolView
        name="arrow.triangle.branch"
        size={13}
        tintColorClassName="accent-foreground"
        type="monochrome"
      />
      <ShimmeringWorkContent
        className="flex-none"
        textClassName="font-t3-medium"
        compact
        icon="arrow.triangle.branch"
        iconSubtleColor="transparent"
        label={props.status.label}
        showIcon={false}
      />
    </StatusLabelRow>
  );
}

function StatusLabelRow(props: {
  readonly animated?: boolean;
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly accessibilityRole?: "button";
  readonly className?: string;
  readonly children: ReactNode;
  readonly onLayout: (event: LayoutChangeEvent) => void;
  readonly onPress?: () => void;
}) {
  const reducedMotion = useReducedMotion();
  const rowClassName = `h-11 flex-row items-center px-4 ${props.className ?? ""}`;
  return (
    <Animated.View
      className="absolute max-w-full"
      entering={props.animated === false || reducedMotion ? undefined : LABEL_ENTERING}
      exiting={props.animated === false || reducedMotion ? undefined : LABEL_EXITING}
      onLayout={props.onLayout}
    >
      {props.onPress ? (
        <Pressable
          accessibilityLabel={props.accessibilityLabel}
          accessibilityHint={props.accessibilityHint}
          accessibilityRole={props.accessibilityRole}
          className={`${rowClassName} active:opacity-70`}
          onPress={props.onPress}
        >
          {props.children}
        </Pressable>
      ) : (
        <View accessible accessibilityLabel={props.accessibilityLabel} className={rowClassName}>
          {props.children}
        </View>
      )}
    </Animated.View>
  );
}

function ScrollToEndButton(props: { readonly disabled?: boolean; readonly onPress: () => void }) {
  const gt = useGT();
  return (
    <ControlPill
      accessibilityLabel={gt`Scroll to end`}
      className="h-11 w-11 bg-transparent"
      disabled={props.disabled}
      icon={{ ios: "chevron.down", android: "keyboard_arrow_down" }}
      onPress={props.onPress}
    />
  );
}

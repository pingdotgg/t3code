import type { SubagentPillSegment } from "@t3tools/client-runtime/state/thread-subagents";
import { GlassContainer, GlassView } from "expo-glass-effect";
import { useGT, plural, part } from "gt-react-native";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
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
import { Menu } from "../../components/ui/Menu";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { BrowserPreviewButton } from "../browser/browser-preview-button";
import { DevicePreviewButton } from "../devices/device-preview-button";
import { DOCK_FIT_ICON_WIDTH, type DockFit, planDockFit } from "./floating-working-control-fit";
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
// Previous, next and scroll to end; the counter comes on top.
const DOCK_BUTTON_WIDTH = 44;
const DOCK_BUTTONS_WIDTH = 3 * DOCK_BUTTON_WIDTH;
// One Tailwind spacing step: Metro sets rem to 14, so `px-3` is 10.5pt, not 12.
const SPACE = 3.5;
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

/** Where the reader is among their own messages; drives the jump pill. */
export interface ThreadPromptSummary {
  readonly threadKey: string;
  readonly current: number;
  readonly total: number;
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
}

export interface ThreadPromptNavigation {
  readonly jump: (direction: "previous" | "next") => void;
  readonly openList: () => void;
}

export function FloatingWorkingControl(props: {
  /** Null without messages of the user's own. Otherwise a pill replaces the scroll-to-end button. */
  readonly dock: (ThreadPromptSummary & ThreadPromptNavigation) | null;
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
  const hasAgents = agents !== null;
  const dock = props.dock;
  // Natural text widths from the hidden row below. They never depend on the fit, so it cannot loop.
  const [textWidths, setTextWidths] = useState<Readonly<Record<string, number>>>({});
  // Only reserve the scroll button's slot while visible; otherwise match the composer's side inset.
  const reservedWidth = props.showScrollToEnd ? SCROLL_BUTTON_WIDTH + CONTROL_ROW_GAP + 24 : 24;
  const availableLabelWidth = Math.max(
    0,
    Math.min(overlayWidth, windowWidth) -
      reservedWidth -
      (actions.length > 0 ? actionWidth : 0) -
      (hasQueue ? queueWidth : 0) -
      (hasAgents ? agentsWidth : 0) -
      (hasPreview ? previewWidth : 0),
  );
  const hasStatus = props.status !== null;
  const hasCapsule = hasStatus || hasQueue || hasAgents || hasPreview;
  const previewWords = !(
    hasStatus ||
    hasAgents ||
    hasQueue ||
    (props.devicePreview !== null && props.browserPreview !== null)
  );
  const queuedLabel = gt`${plural(
    { count: props.queuedCount },
    {
      other: part`${{ count: props.queuedCount }} queued`,
    },
  )}`;
  const texts: Record<string, string> = {};
  if (dock) {
    texts.counter = `${dock.total}/${dock.total}`;
    if (props.status?.kind === "goal") {
      texts.status = [props.status.label, props.status.usage, props.status.objective]
        .filter(Boolean)
        .join(" · ");
    } else if (props.status !== null) texts.status = props.status.label;
    if (extensionStatus !== null) texts.extension = extensionStatus.label;
    actions.forEach((action, index) => (texts[`action${index}`] = action.label));
    if (agents !== null) texts.agents = agents.label;
    if (hasQueue) texts.queue = queuedLabel;
  }
  const counterWidth = Math.max(44, Math.ceil(textWidths.counter ?? 0) + 14);
  const rowWidth = Math.min(overlayWidth, windowWidth);
  const textWidth = (slot: string) => Math.ceil(textWidths[slot] ?? 0);
  // A lone preview button spells itself out; it is measured whole.
  const measureSlot = (slot: string) => (event: LayoutChangeEvent) => {
    const { width } = event.nativeEvent.layout;
    setTextWidths((current) =>
      Math.abs((current[slot] ?? -1) - width) < 1 ? current : { ...current, [slot]: width },
    );
  };
  // The glass-less capsule and pill each draw a 1pt border.
  const border = useGlass ? 0 : 2;
  // Planned even while the pill is hidden, so it keeps its shape as it leaves.
  const plan =
    dock && hasCapsule
      ? planDockFit({
          room: rowWidth - 24 - 2 * border,
          pillWidth: DOCK_BUTTONS_WIDTH,
          counterWidth,
          status: props.status && {
            kind:
              props.status.kind === "stop"
                ? props.status.unresponsive
                  ? "stop-unresponsive"
                  : "other"
                : props.status.kind === "preparing" || props.status.kind === "extension"
                  ? "other"
                  : props.status.kind,
            width: statusNaturalWidth(props.status, textWidth("status")),
          },
          extensionWidth: extensionStatus === null ? null : 6 * SPACE + textWidth("extension"),
          actions: actions.map((_, index) => ({
            width: 6 * SPACE + 1 + textWidth(`action${index}`),
            tightWidth: 4 * SPACE + 1 + textWidth(`action${index}`),
            forceStop: props.status?.kind === "stop",
          })),
          quiet: [
            ...(props.devicePreview !== null
              ? [
                  {
                    id: "device" as const,
                    width: previewWords ? textWidth("preview") : DOCK_FIT_ICON_WIDTH,
                  },
                ]
              : []),
            ...(props.browserPreview !== null
              ? [
                  {
                    id: "browser" as const,
                    width: previewWords ? textWidth("preview") : DOCK_FIT_ICON_WIDTH,
                  },
                ]
              : []),
            ...(hasAgents
              ? [{ id: "agents" as const, width: 7.5 * SPACE + 13 + textWidth("agents") }]
              : []),
            ...(hasQueue
              ? [
                  {
                    id: "queue" as const,
                    width: Math.min(8 * SPACE + 13 + textWidth("queue"), rowWidth * 0.45),
                  },
                ]
              : []),
          ],
        })
      : null;
  // At the end the capsule is as it would be without the pill.
  const fit: DockFit | null = props.showScrollToEnd ? plan : null;
  const inMenu = (item: Parameters<DockFit["menu"]["has"]>[0]) => fit?.menu.has(item) === true;
  const labelWidth = fit
    ? fit.statusWidth
    : Math.max(0, availableLabelWidth - (extensionStatus === null ? 0 : extensionWidth));
  const showCounter = !hasCapsule || (plan?.counter ?? true);
  const pillWidth = DOCK_BUTTONS_WIDTH + (showCounter ? counterWidth : 0) + border;
  const gap = plan?.gap ?? CONTROL_ROW_GAP;
  const separationProgress = useSharedValue(props.showScrollToEnd ? 1 : 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the Reanimated separation value when scroll-to-end visibility changes
  useEffect(() => {
    separationProgress.set(withTiming(props.showScrollToEnd ? 1 : 0, CONTROL_TIMING));
  }, [props.showScrollToEnd, separationProgress]);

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
  // The pill's slot grows from nothing, so the capsule is exactly centered without it. The pill
  // hangs from the slot's end, which starts it inside the capsule like the scroll button.
  const pillSlotStyle = useAnimatedStyle(() => ({
    width: pillWidth * separationProgress.value,
    marginLeft: -gap * (1 - separationProgress.value),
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the Reanimated capsule width value and measured width when the status goes away
  useEffect(() => {
    if (!hasStatus) {
      measuredWidthRef.current = null;
      capsuleWidth.set(null);
    }
  }, [capsuleWidth, hasStatus]);
  const hasDock = dock !== null;
  const capsuleStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: hasDock ? 0 : CONTROL_SEPARATION * (1 - separationProgress.value) }],
  }));
  const capsuleSizerStyle = useAnimatedStyle(() => ({
    width: capsuleWidth.value ?? 0,
  }));

  // Pressing "Scroll to end" hides it, so it must act on release, not press-in: React Native's
  // responder stays on a view removed mid-touch, and the next tap (often Send) is lost.
  if (!hasCapsule && !props.showScrollToEnd) {
    return null;
  }

  // The capsule regains its full text while the pill is still leaving. The pill's slot gives up the
  // width, so the capsule never runs off screen.
  const rowStyle = dock ? { gap, maxWidth: rowWidth - 24 } : { gap };
  const previewCompact = !previewWords || fit?.quiet === true;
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
  const showStatus = hasStatus && fit?.status !== "menu";
  const showExtension = extensionStatus !== null && !inMenu("extension");
  const showActions = actions.length > 0 && !inMenu("actions");
  const showDevice = props.devicePreview !== null && !inMenu("device");
  const showBrowser = props.browserPreview !== null && !inMenu("browser");
  const showPreview = showDevice || showBrowser;
  const showAgents = agents !== null && !inMenu("agents");
  const showQueue = hasQueue && !inMenu("queue");

  const menuEntries: Array<{
    readonly title: string;
    readonly image: string;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
  }> = [];
  if (inMenu("status") && props.status !== null) {
    menuEntries.push({
      title: props.status.label,
      image: "exclamationmark.triangle",
      disabled: true,
    });
  }
  if (inMenu("extension") && extensionStatus !== null) {
    menuEntries.push({
      title: extensionStatus.label,
      image: "chevron.left.forwardslash.chevron.right",
      onPress: extensionStatus.onPress,
    });
  }
  if (inMenu("actions")) {
    for (const action of actions) {
      menuEntries.push({
        title: action.label,
        image: "target",
        disabled: action.disabled,
        onPress: action.onPress,
      });
    }
  }
  if (inMenu("device") && props.devicePreview !== null) {
    menuEntries.push({
      title: gt`${plural(
        { count: props.devicePreview.count },
        {
          "=1": "View device",
          other: part`View ${{ count: props.devicePreview.count }} devices`,
        },
      )}`,
      image: "iphone",
      onPress: props.devicePreview.onPress,
    });
  }
  if (inMenu("browser") && props.browserPreview !== null) {
    menuEntries.push({
      title: gt`${plural(
        { count: props.browserPreview.count },
        {
          "=1": "View browser",
          other: part`View ${{ count: props.browserPreview.count }} browser tabs`,
        },
      )}`,
      image: "globe",
      onPress: props.browserPreview.onPress,
    });
  }
  if (inMenu("agents") && agents !== null) {
    menuEntries.push({
      title: agents.accessibilityLabel,
      image: "person.2",
      onPress: props.onOpenAgents,
    });
  }
  if (inMenu("queue")) {
    menuEntries.push({ title: queuedLabel, image: "list.number", onPress: props.onOpenQueue });
  }

  const statusContent =
    showStatus && props.status !== null ? (
      fit?.status === "icon" ? (
        <FloatingStatusIcon status={props.status} />
      ) : (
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
      )
    ) : null;

  const capsuleContent = (
    <View className="flex-row items-center">
      {statusContent}
      {showExtension ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={extensionStatus.label}
          accessibilityHint={gt`Shows the full Pi status`}
          onPress={extensionStatus.onPress}
          onLayout={(event) => setExtensionWidth(settleWidth(event.nativeEvent.layout.width))}
          style={{ maxWidth: fit ? fit.extensionWidth : availableLabelWidth * 0.5 }}
          className="h-11 flex-row items-center px-3 active:opacity-70"
        >
          {showStatus ? <View className="absolute left-0 h-4 w-px bg-border" /> : null}
          <Text className="shrink font-t3-medium text-xs text-foreground" numberOfLines={1}>
            {extensionStatus.label}
          </Text>
        </Pressable>
      ) : null}
      {showActions ? (
        <View
          onLayout={(event) => setActionWidth(settleWidth(event.nativeEvent.layout.width))}
          className="h-11 flex-row items-center"
        >
          {actions.map((action) => (
            <Fragment key={action.label}>
              {showStatus || showExtension ? <View className="h-4 w-px bg-border" /> : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={action.accessibilityLabel}
                accessibilityState={{ disabled: action.disabled }}
                disabled={action.disabled}
                onPress={action.onPress}
                style={{ maxWidth: fit?.forceStopMaxWidth ?? undefined }}
                className={`h-11 items-center justify-center active:opacity-70 ${fit?.tight ? "px-2" : "px-3"} ${action.disabled ? "opacity-50" : ""}`}
              >
                <Text
                  className={`font-t3-medium text-xs ${inMenu("status") ? "text-warning-foreground" : "text-foreground"}`}
                  numberOfLines={1}
                >
                  {action.label}
                </Text>
              </Pressable>
            </Fragment>
          ))}
        </View>
      ) : null}
      {showPreview ? (
        <View
          className="h-11 flex-row items-center"
          onLayout={(event) => setPreviewWidth(settleWidth(event.nativeEvent.layout.width))}
        >
          {showStatus || showExtension || showActions ? (
            <View className="h-4 w-px bg-border" />
          ) : null}
          {showDevice && props.devicePreview !== null ? (
            <DevicePreviewButton {...props.devicePreview} compact={previewCompact} />
          ) : null}
          {showBrowser && props.browserPreview !== null ? (
            <BrowserPreviewButton {...props.browserPreview} compact={previewCompact} />
          ) : null}
        </View>
      ) : null}
      {showAgents && agents !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open agents, ${{ agents: agents.accessibilityLabel }}`}
          accessibilityHint={gt`Opens this turn's subagents`}
          onPress={props.onOpenAgents}
          onLayout={(event) => setAgentsWidth(settleWidth(event.nativeEvent.layout.width))}
          className={
            fit?.quiet
              ? "h-11 w-11 items-center justify-center active:opacity-70"
              : "h-11 flex-row items-center gap-1.5 px-3 active:opacity-70"
          }
        >
          {showStatus || showExtension || showActions || showPreview ? (
            <View className="absolute left-0 h-4 w-px bg-border" />
          ) : null}
          <SymbolView
            name="person.2"
            size={fit?.quiet ? 18 : 13}
            tintColorClassName="accent-foreground"
          />
          {fit?.quiet ? (
            agents.label !== "1" ? (
              <CountBadge label={agents.label} />
            ) : null
          ) : (
            <Text className="font-t3-medium text-xs tabular-nums" numberOfLines={1}>
              {agents.label}
            </Text>
          )}
        </Pressable>
      ) : null}
      {showQueue ? (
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
          style={{ maxWidth: rowWidth * 0.45 }}
          className={
            fit?.quiet
              ? "h-11 w-11 items-center justify-center active:opacity-70"
              : "h-11 flex-row items-center gap-2 px-3 active:opacity-70"
          }
        >
          {showStatus || showExtension || showActions || showPreview || showAgents ? (
            <View className="absolute left-0 h-4 w-px bg-border" />
          ) : null}
          <SymbolView
            name="list.number"
            size={fit?.quiet ? 18 : 13}
            tintColorClassName="accent-foreground"
          />
          {fit?.quiet ? (
            props.queuedCount > 1 ? (
              <CountBadge label={String(props.queuedCount)} />
            ) : null
          ) : (
            <Text className="shrink font-t3-medium text-xs tabular-nums" numberOfLines={1}>
              {queuedLabel}
            </Text>
          )}
        </Pressable>
      ) : null}
      {menuEntries.length > 0 ? (
        <Menu
          actions={menuEntries.map((entry, index) => ({
            id: String(index),
            title: entry.title,
            image: entry.image,
            attributes: { disabled: entry.disabled === true },
          }))}
          onPressAction={({ nativeEvent }) => menuEntries[Number(nativeEvent.event)]?.onPress?.()}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`More status`}
            className="h-11 w-11 items-center justify-center active:opacity-70"
          >
            <View className="absolute left-0 h-4 w-px bg-border" />
            <Text className="font-t3-medium text-xs tabular-nums text-foreground">
              {`+${menuEntries.length}`}
            </Text>
          </Pressable>
        </Menu>
      ) : null}
    </View>
  );

  const pill = dock ? (
    <View className="h-11 flex-row items-center" style={{ width: pillWidth - border }}>
      <DockButton
        accessibilityLabel={gt`Previous turn`}
        icon="chevron.up"
        disabled={!dock.hasPrevious}
        onPress={() => dock.jump("previous")}
        onLongPress={dock.openList}
      />
      <DockButton
        accessibilityLabel={gt`Next turn`}
        icon="chevron.down"
        disabled={!dock.hasNext}
        onPress={() => dock.jump("next")}
        onLongPress={dock.openList}
      />
      {showCounter ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Your messages`}
          accessibilityValue={{ text: `${dock.current}/${dock.total}` }}
          onPress={dock.openList}
          style={{ width: counterWidth }}
          className="h-11 items-center justify-center active:opacity-70"
        >
          <View className="absolute left-0 h-4 w-px bg-border" />
          <Text className="font-t3-medium text-xs tabular-nums text-foreground" numberOfLines={1}>
            {`${dock.current}/${dock.total}`}
          </Text>
        </Pressable>
      ) : null}
      <View>
        <View className="absolute left-0 top-3.5 h-4 w-px bg-border" />
        <DockButton
          accessibilityLabel={gt`Scroll to end`}
          icon="arrow.down.to.line"
          disabled={!props.showScrollToEnd}
          onPress={props.onScrollToEnd}
        />
      </View>
    </View>
  ) : null;
  const pillAccessibility = {
    pointerEvents: props.showScrollToEnd ? ("auto" as const) : ("none" as const),
    accessibilityElementsHidden: !props.showScrollToEnd,
    importantForAccessibility: props.showScrollToEnd
      ? ("auto" as const)
      : ("no-hide-descendants" as const),
  };

  return (
    <Animated.View
      pointerEvents="box-none"
      className="absolute left-0 right-0 z-20 items-center"
      style={[{ top: -CONTROL_OVERLAY_OFFSET }, liftStyle]}
      onLayout={(event) => setOverlayWidth(event.nativeEvent.layout.width)}
      entering={useGlass || extensionOnly || reducedMotion ? undefined : CONTROL_ENTERING}
      exiting={useGlass || extensionOnly || reducedMotion ? undefined : CONTROL_EXITING}
    >
      {dock ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="absolute left-0 top-0 items-start opacity-0"
          style={{ width: 4000 }}
        >
          {Object.entries(texts).map(([slot, text]) => (
            <Text
              key={slot}
              className="font-t3-medium text-xs tabular-nums"
              numberOfLines={1}
              onLayout={measureSlot(slot)}
            >
              {text}
            </Text>
          ))}
          {previewWords && props.devicePreview !== null ? (
            <View onLayout={measureSlot("preview")}>
              <DevicePreviewButton {...props.devicePreview} compact={false} />
            </View>
          ) : previewWords && props.browserPreview !== null ? (
            <View onLayout={measureSlot("preview")}>
              <BrowserPreviewButton {...props.browserPreview} compact={false} />
            </View>
          ) : null}
        </View>
      ) : null}
      {hasCapsule && useGlass ? (
        <UniwindGlassContainer
          spacing={GLASS_MERGE_SPACING}
          pointerEvents="box-none"
          className="flex-row items-center"
          style={rowStyle}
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

          {pill ? (
            <Animated.View pointerEvents="box-none" className="h-11 shrink" style={pillSlotStyle}>
              <AnimatedGlassView
                colorScheme={props.colorScheme}
                glassEffectStyle={{
                  style: props.showScrollToEnd ? "regular" : "none",
                  animate: true,
                }}
                isInteractive
                {...pillAccessibility}
                className="absolute right-0 top-0 h-11 rounded-full"
              >
                <Animated.View style={arrowContentStyle}>{pill}</Animated.View>
              </AnimatedGlassView>
            </Animated.View>
          ) : (
            <AnimatedGlassView
              colorScheme={props.colorScheme}
              glassEffectStyle={{
                style: props.showScrollToEnd ? "regular" : "none",
                animate: true,
              }}
              isInteractive
              pointerEvents={props.showScrollToEnd ? "auto" : "none"}
              accessibilityElementsHidden={!props.showScrollToEnd}
              importantForAccessibility={props.showScrollToEnd ? "auto" : "no-hide-descendants"}
              className="h-11 w-11 items-center justify-center rounded-full"
              style={arrowTransformStyle}
            >
              <Animated.View style={arrowContentStyle}>
                <ScrollToEndButton
                  disabled={!props.showScrollToEnd}
                  onPress={props.onScrollToEnd}
                />
              </Animated.View>
            </AnimatedGlassView>
          )}
        </UniwindGlassContainer>
      ) : hasCapsule ? (
        <View pointerEvents="box-none" className="flex-row items-center" style={rowStyle}>
          <Animated.View
            pointerEvents={capsuleInteractive ? "box-none" : "none"}
            className="h-11 items-center justify-center overflow-hidden rounded-full border border-border bg-glass-fallback shadow-md shadow-black/10"
            style={capsuleStyle}
          >
            {capsuleContent}
          </Animated.View>

          {pill ? (
            <Animated.View pointerEvents="box-none" className="h-11 shrink" style={pillSlotStyle}>
              <Animated.View
                {...pillAccessibility}
                className="absolute right-0 top-0 h-11 overflow-hidden rounded-full border border-border bg-glass-fallback shadow-md shadow-black/10"
                style={arrowContentStyle}
              >
                {pill}
              </Animated.View>
            </Animated.View>
          ) : (
            <Animated.View
              pointerEvents={props.showScrollToEnd ? "auto" : "none"}
              accessibilityElementsHidden={!props.showScrollToEnd}
              importantForAccessibility={props.showScrollToEnd ? "auto" : "no-hide-descendants"}
              style={[arrowTransformStyle, arrowContentStyle]}
            >
              <ControlPill
                accessibilityLabel={gt`Scroll to end`}
                className="h-11 w-11 android:h-11 android:w-11 border border-border bg-glass-fallback shadow-md shadow-black/10"
                disabled={!props.showScrollToEnd}
                icon={{ ios: "chevron.down", android: "keyboard_arrow_down" }}
                onPress={props.onScrollToEnd}
              />
            </Animated.View>
          )}
        </View>
      ) : NATIVE_LIQUID_GLASS_SUPPORTED ? (
        <UniwindGlassView
          colorScheme={props.colorScheme}
          glassEffectStyle="regular"
          isInteractive
          className={
            pill ? "h-11 rounded-full" : "h-11 w-11 items-center justify-center rounded-full"
          }
        >
          {pill ?? <ScrollToEndButton onPress={props.onScrollToEnd} />}
        </UniwindGlassView>
      ) : pill ? (
        <View className="h-11 overflow-hidden rounded-full border border-border bg-glass-fallback shadow-md shadow-black/10">
          {pill}
        </View>
      ) : (
        <ControlPill
          accessibilityLabel={gt`Scroll to end`}
          className="h-11 w-11 android:h-11 android:w-11 border border-border bg-glass-fallback shadow-md shadow-black/10"
          icon={{ ios: "chevron.down", android: "keyboard_arrow_down" }}
          onPress={props.onScrollToEnd}
        />
      )}
    </Animated.View>
  );
}

function DockButton(props: {
  readonly accessibilityLabel: string;
  readonly icon: "chevron.up" | "chevron.down" | "arrow.down.to.line";
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly onLongPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      style={{ width: DOCK_BUTTON_WIDTH }}
      className={`h-11 items-center justify-center active:opacity-70 ${props.disabled ? "opacity-30" : ""}`}
    >
      <SymbolView name={props.icon} size={17} tintColorClassName="accent-foreground" />
    </Pressable>
  );
}

function CountBadge(props: { readonly label: string }) {
  return (
    <View className="absolute right-0.5 top-1.5 min-w-4 items-center rounded-full bg-primary px-1">
      <Text className="text-2xs font-t3-bold text-primary-foreground">{props.label}</Text>
    </View>
  );
}

/** The status label's natural width: its padding, leading icon, gap and text. */
function statusNaturalWidth(status: FloatingWorkingStatus, textWidth: number) {
  const padding = 8 * SPACE;
  switch (status.kind) {
    case "connection":
      return padding + 4 * SPACE + Math.min(textWidth, 260);
    case "stop":
      return padding + (status.unresponsive ? 13 : 20) + 2 * SPACE + textWidth;
    case "extension":
      return padding + 10 + 1.5 * SPACE + textWidth;
    case "preparing":
      return padding + 13 + 1.5 * SPACE + textWidth;
    case "goal":
    case "child-input":
      return padding + 13 + 2 * SPACE + textWidth;
  }
}

/** The whole status as its icon, when not even a shortened label fits. */
function FloatingStatusIcon({ status }: { readonly status: FloatingWorkingStatus }) {
  const gt = useGT();
  const icon =
    status.kind === "connection" ? (
      <View className="h-2 w-2 rounded-full bg-red-500" />
    ) : status.kind === "stop" && !status.unresponsive ? (
      <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
    ) : (
      <SymbolView
        name={
          status.kind === "stop"
            ? "exclamationmark.triangle"
            : status.kind === "goal"
              ? "target"
              : status.kind === "child-input"
                ? "text.bubble"
                : status.kind === "preparing"
                  ? "arrow.triangle.branch"
                  : "chevron.left.forwardslash.chevron.right"
        }
        size={18}
        tintColorClassName={
          status.kind === "stop" ? "accent-warning-foreground" : "accent-foreground"
        }
        type="monochrome"
      />
    );
  const label =
    status.kind === "goal" || status.kind === "child-input"
      ? status.accessibilityLabel
      : status.label;
  return "onPress" in status ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={
        status.kind === "goal" ? gt`Shows the goal objective and usage` : undefined
      }
      onPress={status.onPress}
      className="h-11 w-11 items-center justify-center active:opacity-70"
    >
      {icon}
    </Pressable>
  ) : (
    <View accessible accessibilityLabel={label} className="h-11 w-11 items-center justify-center">
      {icon}
    </View>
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

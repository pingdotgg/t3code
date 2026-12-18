import { useEffect, useState, type ReactNode } from "react";
import { I18nManager, Platform, useWindowDimensions, type ViewStyle } from "react-native";
import Animated, {
  Easing,
  FadeIn,
  type LayoutAnimationFunction,
  ReduceMotion,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAdaptiveWorkspaceLayout } from "../features/layout/AdaptiveWorkspaceLayout";
import { useSidebarWorkspaceTabs } from "../features/layout/workspace/useSystemWorkspaceTabBar";
import { useAndroidFloatingTabs } from "../features/settings/appearance/AppearancePreferencesProvider";
import { compactEditorInsets } from "../features/threads/compactEditorInsets";
import {
  useDeviceType,
  useDuoBottomBarInset,
  useNativeLayoutMetrics,
} from "../native/native-layout-metrics";
import type { ScaledTextRole } from "../features/settings/appearance/useScaledTextRole";
import { MOBILE_TYPOGRAPHY } from "../lib/typography";
import { useUniwindTheme } from "../lib/useUniwindTheme";
import { GlassSurface } from "./ui/GlassSurface";

/** Android eases the composer's height on the UI thread, so the screen follows it frame by frame. */
export const COMPOSER_EASES_HEIGHT = Platform.OS === "android";

const COLLAPSED_EDITOR_DEFAULT_INSET = 6;
// iOS puts line-height slack above glyphs. DM Sans's lowercase midline is
// descender (0.31em) + half x-height (0.504em) above the line bottom.
const LOWERCASE_MIDLINE_EM = 0.562;

function lowercaseMidline(text: ScaledTextRole): number {
  return text.lineHeight - LOWERCASE_MIDLINE_EM * text.fontSize;
}

function collapsedEditorInset(text: ScaledTextRole): number {
  const shift = lowercaseMidline(text) - lowercaseMidline(MOBILE_TYPOGRAPHY.body);
  return Math.max(0, Math.round(COLLAPSED_EDITOR_DEFAULT_INSET - shift));
}

const EXPANDED_EDITOR_INSET = 14;
// Room under the expanded editor for the toolbar row.
const EXPANDED_EDITOR_BOTTOM = 52;
// The toolbar row under the stacked editor, and the height the text row is centred in. Giving both
// rows the same height makes the text and the controls sit the same distance from the surface
// edges at every density, font scale and form factor, with no per-device offsets.
const STACKED_ROW_HEIGHT = 44;
const BLUR_EASE_GRACE_MS = 1000;
// Material 3 standard easing.
const STACKED_HEIGHT_TIMING = {
  duration: 180,
  easing: Easing.bezier(0.2, 0, 0, 1),
  reduceMotion: ReduceMotion.System,
} as const;

/** `hasContent`: a draft, or a placeholder that wraps (`placeholderHint`), so it may need the row. */
export function useCompactComposerEditor(
  text: ScaledTextRole,
  hasContent: boolean,
  animate: boolean,
  stacked = false,
) {
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [contentSize, setContentSize] = useState({ width: 0, height: 0 });
  const [compactWidth, setCompactWidth] = useState(0);
  const contentHeight = contentSize.height;
  const rowWidth = useSharedValue(0);
  const editorX = useSharedValue(0);
  const editorWidth = useSharedValue(0);
  const lineBox = Math.ceil(text.lineHeight);
  const inset = stacked
    ? // Centre one line in the toolbar-height row; a taller line keeps the regular inset.
      Math.max(COLLAPSED_EDITOR_DEFAULT_INSET, Math.floor((STACKED_ROW_HEIGHT - lineBox) / 2))
    : Platform.OS === "android"
      ? COLLAPSED_EDITOR_DEFAULT_INSET
      : collapsedEditorInset(text);
  const minimum = Math.max(INLINE_EDITOR_HEIGHT, lineBox + 2 * inset);
  const maxLines = stacked && windowWidth > windowHeight && windowHeight < 500 ? 3 : 4;
  const maxHeight = Math.max(minimum, text.lineHeight * maxLines + 2 * inset);
  const height = Math.max(minimum, Math.min(maxHeight, contentHeight + 2 * inset));
  // A line that fits the expanded editor may still overflow its compact slot.
  // Compare its measured width too so widening cannot trigger a collapse loop.
  const isExpanded =
    stacked ||
    (hasContent &&
      (contentHeight > text.lineHeight * 1.5 ||
        (compactWidth > 0 && contentSize.width > compactWidth)));
  const compactRowHeight = Math.max(44, minimum);
  const compactBottom = (compactRowHeight - minimum) / 2;
  const isRTL = I18nManager.isRTL;
  const expandedRowHeight = height + EXPANDED_EDITOR_BOTTOM;
  const target = isExpanded ? 1 : 0;
  const expansion = useSharedValue(target);
  const expansionTarget = useSharedValue(target);
  // Only a new target moves the editor. A send blurs it mid-collapse, and stopping to snap there
  // would drop the composer, and the feed resting on it, in one frame.
  useAnimatedReaction(
    () => target,
    (next) => {
      if (next === expansionTarget.get()) return;
      expansionTarget.set(next);
      expansion.set(
        animate && !stacked
          ? withTiming(next, {
              duration: COMPOSER_TRANSITION_DURATION_MS,
              reduceMotion: ReduceMotion.System,
            })
          : next,
      );
    },
    [target, animate, stacked],
  );
  const viewportHeight = useSharedValue(height);
  const viewportTarget = useSharedValue(height);
  // A send blurs the editor before its emptied height arrives, so a height change still eases for
  // a moment after focus is lost. A thread switch or restored draft, long after, lands in place.
  const easeUntil = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors focus into a UI-thread shared value that the height reaction reads when the editor's height changes
  useEffect(() => {
    if (animate) easeUntil.set(Infinity);
    else if (easeUntil.get() === Infinity) easeUntil.set(Date.now() + BLUR_EASE_GRACE_MS);
  }, [animate, easeUntil]);
  useAnimatedReaction(
    () => height,
    (next) => {
      if (next === viewportTarget.get()) return;
      viewportTarget.set(next);
      viewportHeight.set(
        stacked && Date.now() < easeUntil.get() ? withTiming(next, STACKED_HEIGHT_TIMING) : next,
      );
    },
  );
  // True while the height is still moving; the screen follows it on the UI thread meanwhile.
  const isResizing = useDerivedValue(
    () => stacked && Math.abs(viewportHeight.value - viewportTarget.value) > 0.5,
  );
  // How much taller than its one-line minimum the editor is right now, frame by frame.
  const growth = useDerivedValue(() => (stacked ? viewportHeight.value - minimum : 0));
  const editorStyle = useAnimatedStyle(() => {
    if (stacked) {
      return {
        position: "absolute",
        overflow: "hidden",
        opacity: 1,
        height: viewportHeight.value,
        top: 0,
        left: EXPANDED_EDITOR_INSET,
        right: EXPANDED_EDITOR_INSET,
      };
    }
    const compactInsets = compactEditorInsets({
      slotX: editorX.value,
      slotWidth: editorWidth.value,
      rowWidth: rowWidth.value,
      isRTL,
    });
    const progress = expansion.value;
    // Hanging from the row top lets the text ride the growing edge and ignore the stale
    // height measured while it still wrapped in the compact slot. Layout props only:
    // Reanimated applies transforms frames ahead of layout, which tore the text from its frame.
    return {
      position: "absolute",
      overflow: "hidden",
      // The compact slot is unknown until its first layout, so the editor would draw over the + button.
      opacity: isExpanded || editorWidth.value > 0 ? 1 : 0,
      height,
      top: compactBottom * (1 - progress),
      left: compactInsets.left + (EXPANDED_EDITOR_INSET - compactInsets.left) * progress,
      // Snapping the far edge keeps the line from rewrapping while the near edge moves.
      right: isExpanded ? EXPANDED_EDITOR_INSET : compactInsets.right,
    };
  });
  // The editor row's height on the UI thread, which leads the row's layout while it animates.
  const rowHeight = useDerivedValue(() =>
    stacked
      ? viewportHeight.value + STACKED_ROW_HEIGHT
      : compactRowHeight + (expandedRowHeight - compactRowHeight) * expansion.value,
  );
  const containerStyle = useAnimatedStyle(() => ({ height: rowHeight.value }));
  return {
    isExpanded,
    isResizing,
    growth,
    rowHeight,
    containerStyle,
    // The expanded toolbar takes the row the text is leaving; reveal it once the text has lifted.
    // An entering animation hides it from its first frame, which a shared-value opacity cannot.
    toolbarControlsEntering:
      animate && isExpanded && !stacked
        ? FadeIn.delay(COMPOSER_TRANSITION_DURATION_MS / 2)
            .duration(COMPOSER_TRANSITION_DURATION_MS / 2)
            .reduceMotion(ReduceMotion.System)
        : undefined,
    editorStyle,
    onRowLayout: (event: { nativeEvent: { layout: { width: number } } }) => {
      rowWidth.set(event.nativeEvent.layout.width);
    },
    onEditorLayout: (event: { nativeEvent: { layout: { x: number; width: number } } }) => {
      // The expanded toolbar gives this slot to the model control. Keep the
      // compact geometry for the return transition, rather than recording zero.
      if (!isExpanded) {
        editorX.set(event.nativeEvent.layout.x);
        editorWidth.set(event.nativeEvent.layout.width);
        setCompactWidth(Math.max(0, event.nativeEvent.layout.width - 8));
      }
    },
    editorProps: {
      singleLineCentered: !isExpanded,
      scrollEnabled: Platform.OS === "android" || contentHeight >= text.lineHeight * 4,
      contentInsetVertical: inset,
      onContentSizeChange: (size: { width: number; height: number }) => {
        setContentSize(size);
      },
      // The native editor keeps room for the next line: Android can scroll to the new caret
      // before the animated viewport receives the size event.
      style: stacked
        ? ({ position: "absolute", top: 0, left: 0, right: 0, height: maxHeight } as const)
        : { flex: 1 },
    },
  };
}

/** The thread composer's editor: it animates while focused, and is stacked on Android. */
export function useThreadComposerEditor(
  text: ScaledTextRole,
  hasContent: boolean,
  focused: boolean,
) {
  return useCompactComposerEditor(text, hasContent, focused, COMPOSER_EASES_HEIGHT);
}

export const COMPOSER_TRANSITION_DURATION_MS = 220;
// Side panes animate dock width; nested horizontal transitions would make the surface trail the toolbar.
const composerHeightTransition: LayoutAnimationFunction = (values) => {
  "worklet";
  const timing = {
    duration: COMPOSER_TRANSITION_DURATION_MS,
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      originX: values.targetOriginX,
      originY: values.currentOriginY,
      width: values.targetWidth,
      height: values.currentHeight,
    },
    animations: {
      originX: values.targetOriginX,
      originY: withTiming(values.targetOriginY, timing),
      width: values.targetWidth,
      height: withTiming(values.targetHeight, timing),
    },
  };
};
const COMPOSER_LAYOUT_TRANSITION = Platform.OS === "android" ? undefined : composerHeightTransition;
// Share of the one-row composer the draft keeps; a long model name truncates first.
export const INLINE_EDITOR_MIN_WIDTH = "40%";
const INLINE_EDITOR_HEIGHT = 36;

const AnimatedGlassSurface = Animated.createAnimatedComponent(GlassSurface);

export function ComposerSurface(props: {
  readonly children: ReactNode;
  readonly style: ViewStyle;
  readonly animateLayout?: boolean;
  readonly tone?: "warning";
}) {
  const colors = useUniwindTheme();
  const targetBorderRadius =
    typeof props.style.borderRadius === "number" ? props.style.borderRadius : 0;
  const shouldAnimate = props.animateLayout !== false && Platform.OS !== "android";
  const animatedBorderRadius = useDerivedValue(() =>
    shouldAnimate
      ? withTiming(targetBorderRadius, {
          duration: COMPOSER_TRANSITION_DURATION_MS,
          reduceMotion: ReduceMotion.System,
        })
      : targetBorderRadius,
  );
  const borderCurve = props.style.borderCurve;
  const animatedShapeStyle = useAnimatedStyle(() => ({
    borderRadius: animatedBorderRadius.value,
    ...(borderCurve ? { borderCurve } : {}),
  }));
  const layoutTransition = shouldAnimate ? COMPOSER_LAYOUT_TRANSITION : undefined;

  // Animate every native frame or glass and content jump to final height inside the clip.
  return (
    <Animated.View
      className={
        Platform.OS === "android" ? undefined : "shadow-[0_6px_28px] shadow-adaptive-black-a15-a35"
      }
      layout={layoutTransition}
      style={[
        animatedShapeStyle,
        {
          overflow: "hidden",
        },
      ]}
    >
      <AnimatedGlassSurface
        chrome="none"
        fallbackColor={colors["--color-composer-surface"]}
        fallbackClassName="border border-composer-border"
        glassEffectStyle="regular"
        pointerEvents="none"
        tintColor="transparent"
        layout={layoutTransition}
        style={[{ position: "absolute", inset: 0 }, animatedShapeStyle]}
      >
        {null}
      </AnimatedGlassSurface>
      <Animated.View
        collapsable={false}
        className={props.tone === "warning" ? "bg-warning" : undefined}
        layout={layoutTransition}
        style={[props.style, animatedShapeStyle]}
      >
        {props.children}
      </Animated.View>
    </Animated.View>
  );
}

/** Space below the composer pill, inside the bottom inset it is given. */
export const COMPOSER_BOTTOM_GUTTER = 6;
// Android gesture navigation insets stay at or under this; three-button navigation is taller.
const GESTURE_NAV_MAX_INSET = 32;
const GESTURE_NAV_COMPOSER_TUCK = 8;

/** Control size and pill shape: larger beside a sidebar tab picker and on iPad. */
export function useComposerChrome() {
  const { layout } = useAdaptiveWorkspaceLayout();
  const floatingSidebarComposer = useAndroidFloatingTabs() && layout.usesSplitView;
  const sidebarWorkspaceTabs = useSidebarWorkspaceTabs();
  const deviceType = useDeviceType();
  const usesLargeControls = sidebarWorkspaceTabs === "picker" || deviceType === "pad";
  return {
    usesLargeControls,
    controlSize: usesLargeControls ? ("large" as const) : ("regular" as const),
    borderRadius: usesLargeControls ? 31 : 27,
    paddingVertical: usesLargeControls ? 9 : floatingSidebarComposer ? 6 : 2,
  };
}

/**
 * The inset below a composer pinned to the bottom of a page. Fixed while the keyboard animates:
 * changing it at keyboardDidHide makes the composer land low, then jump back above the safe area.
 */
export function useComposerBottomInset() {
  const insets = useSafeAreaInsets();
  const windowMetrics = useNativeLayoutMetrics();
  const { layout } = useAdaptiveWorkspaceLayout();
  const bottomBarInset = useDuoBottomBarInset();
  const hasSidebarTabBar = useSidebarWorkspaceTabs() === "picker";
  // A pushed screen temporarily inherits the outgoing tab bar's safe area.
  // Use the window edge so hiding that bar cannot move the composer mid-push.
  const bottomSafeArea =
    Platform.OS === "ios" ? (windowMetrics?.safeArea.bottom ?? insets.bottom) : insets.bottom;
  // The pill already adds its own gutter; iPad and Duo align its edge with the native bar.
  const alignedBottomInset =
    bottomBarInset ??
    (Platform.OS === "ios" && Platform.isPad
      ? Math.max(bottomSafeArea, 12) - (layout.usesSplitView ? 5 : 0)
      : undefined);
  // Gesture navigation reserves a strip that only the thin pill uses, so the composer sits lower.
  // A three-button bar is taller and opaque, so its full inset stays.
  const gestureNavTuck =
    Platform.OS === "android" && bottomSafeArea > 0 && bottomSafeArea <= GESTURE_NAV_MAX_INSET
      ? GESTURE_NAV_COMPOSER_TUCK
      : 0;
  // The Duo's floating sidebar pill ends three points below the composer's usual gutter.
  return Math.max(
    0,
    (alignedBottomInset !== undefined
      ? alignedBottomInset - COMPOSER_BOTTOM_GUTTER
      : Math.max(bottomSafeArea - gestureNavTuck, 12)) - (hasSidebarTabBar ? 3 : 0),
  );
}

/** The editor's text style: the composer's scaled role in the theme's foreground color. */
export function useComposerTextStyle(text: ScaledTextRole) {
  return { ...text, color: useUniwindTheme()["--color-foreground"] };
}

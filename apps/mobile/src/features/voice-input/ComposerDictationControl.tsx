import type { VoiceInputPhase, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { useGT } from "gt-react-native";
import { memo, useEffect, useEffectEvent, useRef, type ReactNode, type Ref } from "react";
import {
  AccessibilityInfo,
  Linking,
  Platform,
  Pressable,
  Text as SystemText,
  View,
  type ViewInstance,
} from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  withTiming,
  withSpring,
  type EntryExitAnimationFunction,
  type LayoutAnimation,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { ComposerSurface } from "../../components/ComposerSurface";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { ComposerSendPillSlot } from "../../components/ComposerToolbar";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { cn } from "../../lib/cn";
import type { VoiceComposerPresentation } from "./voiceInputPresentation";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";

const DICTATION_TIMING = {
  duration: 220,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
} as const;
export const DICTATION_SPRING = {
  stiffness: 300,
  damping: 29,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
} as const;

function toolbarMorph(entering: boolean): () => LayoutAnimation {
  return () => {
    "worklet";
    return {
      initialValues: {
        opacity: entering ? 0 : 1,
        transform: [{ scale: entering ? 0.96 : 1 }],
      },
      animations: {
        opacity: withTiming(entering ? 1 : 0, {
          ...DICTATION_TIMING,
          duration: entering ? 170 : 100,
        }),
        transform: [{ scale: withSpring(entering ? 1 : 0.96, DICTATION_SPRING) }],
      },
    };
  };
}

function settled(
  animation: () => LayoutAnimation,
  onFinished: (() => void) | undefined,
): EntryExitAnimationFunction {
  if (!onFinished) return animation;
  return () => {
    "worklet";
    return {
      ...animation(),
      // A layout change, such as an error row appearing, can interrupt the animation; report it anyway.
      callback: () => {
        "worklet";
        scheduleOnRN(onFinished);
      },
    };
  };
}

const TOOLBAR_ENTERING = toolbarMorph(true);
const TOOLBAR_EXITING = toolbarMorph(false);
const WAVEFORM_SPRING = {
  stiffness: 340,
  damping: 30,
  reduceMotion: ReduceMotion.System,
} as const;

function focusForScreenReader(view: ViewInstance | null) {
  if (!view) return;
  // TalkBack ignores a focus event while it has focus elsewhere; it always follows a hover.
  AccessibilityInfo.sendAccessibilityEvent(
    view,
    Platform.OS === "android" ? "viewHoverEnter" : "focus",
  );
}

/**
 * Hiding the draft row and swapping in the dictation toolbar drops screen reader focus, and TalkBack
 * then moves it to the header. Hand it to the control that replaced the one the user activated.
 */
export function useDictationAccessibilityFocus() {
  const startRef = useRef<ViewInstance>(null);
  const finishRef = useRef<ViewInstance>(null);
  return {
    startRef,
    finishRef,
    focusStart: () => focusForScreenReader(startRef.current),
    focusFinish: () => focusForScreenReader(finishRef.current),
  };
}

export function ComposerDictationDraftContent(props: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly compact: boolean;
  readonly hidden: boolean;
}) {
  const hidden = props.hidden;
  const progress = useDerivedValue(() => withSpring(hidden ? 0 : 1, DICTATION_SPRING));
  const compact = props.compact;
  const animatedStyle = useAnimatedStyle(() => ({
    opacity: compact ? progress.value : 1,
    transform: [{ scale: compact ? 0.97 + 0.03 * progress.value : 1 }],
  }));

  return (
    <Animated.View
      accessibilityElementsHidden={props.hidden}
      importantForAccessibility={props.hidden ? "no-hide-descendants" : "auto"}
      collapsable={false}
      className={props.className}
      pointerEvents={props.hidden ? "none" : "auto"}
      style={animatedStyle}
    >
      {props.children}
    </Animated.View>
  );
}

export function ComposerDictationToolbar(props: {
  readonly children: ReactNode;
  readonly showsDictation: boolean;
  readonly visible?: boolean;
  readonly onShown?: () => void;
  readonly onHidden?: () => void;
}) {
  const reducedMotion = useReducedMotion();
  const entering = settled(TOOLBAR_ENTERING, props.onShown);
  const exiting = settled(TOOLBAR_EXITING, props.onHidden);
  const shown = props.visible !== false;
  const reportShown = useEffectEvent(() => props.onShown?.());
  const reportHidden = useEffectEvent(() => props.onHidden?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores screen reader focus when the reduced-motion toolbar mounts or unmounts
  useEffect(() => {
    if (!reducedMotion || !shown) return;
    const frame = requestAnimationFrame(reportShown);
    return () => {
      cancelAnimationFrame(frame);
      requestAnimationFrame(reportHidden);
    };
  }, [reducedMotion, shown]);

  return (
    <View className="relative h-[44px] overflow-hidden">
      {props.visible !== false ? (
        <Animated.View
          key={props.showsDictation ? "dictation" : "draft"}
          className="absolute inset-0"
          entering={reducedMotion ? undefined : entering}
          exiting={reducedMotion ? undefined : exiting}
        >
          {props.children}
        </Animated.View>
      ) : null}
    </View>
  );
}

const WaveformBar = memo(function WaveformBar(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly distance: number;
  readonly height: number;
}) {
  const { audioLevels, distance, height } = props;
  const animatedStyle = useAnimatedStyle(() => {
    const level = audioLevels.value[VOICE_WAVEFORM_SAMPLE_COUNT - 1 - distance] ?? 0;
    const amplitude = level * (1 - distance * 0.1);
    return {
      opacity: withTiming(0.28 + amplitude * 0.72, DICTATION_TIMING),
      transform: [{ scaleY: withSpring((2 + amplitude * (height - 2)) / height, WAVEFORM_SPRING) }],
    };
  });

  return (
    <Animated.View
      className="w-[3px] rounded-full bg-foreground"
      style={[{ height }, animatedStyle]}
    />
  );
});

export const CompactVoiceWaveform = memo(function CompactVoiceWaveform(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly compact?: boolean;
  readonly height?: number | undefined;
}) {
  const radius = props.compact === false ? VOICE_WAVEFORM_SAMPLE_COUNT - 1 : 3;
  const height = props.compact === false ? Math.min(24, props.height ?? 24) : 14;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="shrink flex-row items-center justify-center gap-[3px] overflow-hidden"
      style={{ height }}
    >
      {Array.from({ length: radius * 2 + 1 }, (_, index) => (
        <WaveformBar
          key={index}
          audioLevels={props.audioLevels}
          height={height}
          distance={Math.abs(index - radius)}
        />
      ))}
    </View>
  );
});

export function VoiceWaveform(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly height?: number;
}) {
  return (
    <View className="flex-1 items-center justify-center">
      <CompactVoiceWaveform audioLevels={props.audioLevels} compact={false} height={props.height} />
    </View>
  );
}
const LEVEL_PILL_WIDTH = 160;
const LEVEL_PILL_BAR_HEIGHT = 20;

/** The level for a draft that already had text when dictation began, floated above the composer. */
export function ComposerDictationLevelPill(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      className="items-center"
    >
      <ComposerSurface
        animateLayout={false}
        style={{ borderRadius: 18, borderCurve: "circular", paddingHorizontal: 12 }}
      >
        <View className="h-9 flex-row items-center" style={{ width: LEVEL_PILL_WIDTH }}>
          <VoiceWaveform audioLevels={props.audioLevels} height={LEVEL_PILL_BAR_HEIGHT} />
        </View>
      </ComposerSurface>
    </View>
  );
}

/** Use system tabular figures; DM Sans lacks them and would jitter. */
export function DictationElapsedTime(props: {
  readonly seconds: number;
  readonly className?: string;
}) {
  return (
    <SystemText
      className={cn("text-xs", props.className)}
      numberOfLines={1}
      style={{ fontVariant: ["tabular-nums"] }}
    >
      {Math.floor(props.seconds / 60)}:{String(props.seconds % 60).padStart(2, "0")}
    </SystemText>
  );
}

function VoiceActionButton({
  ref,
  ...props
}: {
  readonly ref?: Ref<ViewInstance>;
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
  readonly variant?: "plain" | "primary";
}) {
  const { scale } = useAndroidControlSizing();
  const { primaryFill } = useAppearancePreferences().surfaceTokens;
  const variant = props.variant ?? "plain";
  const accentFill = variant === "primary" && !props.disabled ? primaryFill : undefined;
  const large = props.size === "large";
  const circleSize = Math.round((large ? 44 : 30) * scale);
  const iconSize = Math.round(
    (variant === "primary" ? (large ? 20 : 16) : large ? 22 : 18) * scale,
  );

  return (
    <Pressable
      ref={ref}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className={cn(
        "size-[44px] shrink-0 items-center justify-center",
        !props.disabled && "active:opacity-70",
      )}
      disabled={props.disabled}
      onPress={props.disabled ? undefined : props.onPress}
      style={{
        opacity: props.disabled ? 0.4 : 1,
        // Keeps the primary circle concentric with the large composer corner.
        // An undefined width would still override the class's 44px width.
        ...(variant === "primary" && large ? { width: 62 } : null),
      }}
    >
      <View
        className={cn(
          "items-center justify-center",
          variant === "primary" ? "rounded-full bg-primary" : "size-[44px]",
        )}
        style={
          variant === "primary"
            ? { width: circleSize, height: circleSize, backgroundColor: accentFill }
            : undefined
        }
      >
        <SymbolView
          name={props.icon}
          size={iconSize}
          weight={variant === "primary" ? "semibold" : "regular"}
          tintColor={accentFill ? "#ffffff" : undefined}
          tintColorClassName={
            accentFill
              ? undefined
              : variant === "primary"
                ? "accent-primary-foreground"
                : "accent-icon-muted"
          }
          type="monochrome"
        />
      </View>
    </Pressable>
  );
}

export function ComposerDictationError(props: {
  readonly state: VoiceInputState;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const { state } = props;
  if (state.phase !== "error" || !state.error) return null;
  const settings = state.errorAction === "settings" || state.errorCode === "microphone-blocked";
  return (
    <View className="min-w-0 flex-row items-center gap-2 px-4 py-3">
      <Text
        accessibilityRole="alert"
        className={cn(
          "min-w-0 flex-1 text-sm",
          settings ? "text-foreground-muted" : "text-danger-foreground",
        )}
      >
        {state.error}
      </Text>
      {settings ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open microphone settings`}
          className="min-h-11 justify-center px-2 active:opacity-70"
          onPress={() => {
            props.onDismiss();
            void Linking.openSettings().catch(() => {});
          }}
        >
          <Text className="text-sm text-foreground">{gt`Settings`}</Text>
        </Pressable>
      ) : null}
      <Pressable
        accessibilityLabel={gt`Dismiss voice input error`}
        accessibilityRole="button"
        className="size-7 items-center justify-center active:opacity-70"
        hitSlop={8}
        onPress={props.onDismiss}
      >
        <SymbolView
          name="xmark"
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}

export function ComposerDictationStatus(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly elapsedSeconds: number;
  readonly phase: VoiceInputPhase;
  readonly presentation: VoiceComposerPresentation;
}) {
  const recording = props.phase === "recording";
  const processing = props.phase === "transcribing" || props.phase === "post-processing";
  const waveformStyle = useAnimatedStyle(() => ({
    opacity: withTiming(recording ? 1 : 0, DICTATION_TIMING),
  }));
  const labelStyle = useAnimatedStyle(() => ({
    opacity: withTiming(recording ? 0 : 1, DICTATION_TIMING),
  }));

  if (!props.presentation.statusLabel || props.presentation.statusKind === "error") return null;
  return (
    <View
      accessible
      accessibilityLabel={props.presentation.statusLabel}
      accessibilityLiveRegion={recording ? "none" : "polite"}
      className="relative h-11 min-w-0 flex-1"
    >
      <Animated.View
        className="absolute inset-0 min-w-0 flex-row items-center justify-center gap-2 px-1"
        style={waveformStyle}
      >
        <CompactVoiceWaveform audioLevels={props.audioLevels} compact={false} />
        <DictationElapsedTime
          className="min-w-8 text-foreground-muted"
          seconds={props.elapsedSeconds}
        />
      </Animated.View>
      <Animated.View
        className="absolute inset-0 flex-row items-center justify-center gap-2 px-2"
        style={labelStyle}
      >
        {processing ? (
          <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
        ) : null}
        <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
          {props.presentation.statusLabel}
        </Text>
      </Animated.View>
    </View>
  );
}

export function ComposerDictationCancelAction(props: {
  readonly size?: "regular" | "large";
  readonly presentation: VoiceComposerPresentation;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  if (props.presentation.leadingAction !== "cancel") return null;
  return (
    <VoiceActionButton
      size={props.size}
      accessibilityLabel={gt`Cancel dictation`}
      icon="xmark"
      onPress={props.onCancel}
    />
  );
}

export function ComposerDictationPrimaryAction({
  ref,
  ...props
}: {
  readonly ref?: Ref<ViewInstance>;
  readonly size?: "regular" | "large";
  readonly state: VoiceInputState;
  readonly presentation: VoiceComposerPresentation;
  readonly isAvailable: boolean;
  readonly disabled?: boolean;
  readonly onStart: () => void;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  if (props.presentation.trailingAction === "confirm") {
    if (!props.presentation.confirmationEnabled) return <View className="size-11 shrink-0" />;
    return (
      <VoiceActionButton
        ref={ref}
        size={props.size}
        accessibilityLabel={gt`Finish dictation`}
        icon="checkmark"
        onPress={props.onConfirm}
        variant="primary"
      />
    );
  }

  return <ComposerDictationStartAction ref={ref} {...props} />;
}

/**
 * Single-slot dictation button: mic when idle or errored, stop while recording,
 * and a non-tappable spinner while preparing or finishing.
 */
export function ComposerDictationButton(props: {
  readonly size?: "regular" | "large";
  readonly state: VoiceInputState;
  readonly statusLabel: string | null;
  readonly isAvailable: boolean;
  readonly disabled?: boolean;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  if (!props.isAvailable) return null;

  const phase = props.state.phase;
  const openSettings = phase === "error" && props.state.errorAction === "settings";
  const busy = phase === "preparing" || phase === "transcribing" || phase === "post-processing";
  const recording = phase === "recording";

  return (
    <ComposerSendPillSlot
      kind="mic"
      size={props.size}
      accessibilityLabel={
        busy
          ? (props.statusLabel ?? gt`Preparing voice input`)
          : recording
            ? gt`Stop voice input`
            : openSettings
              ? gt`Open microphone settings`
              : gt`Start dictation`
      }
      disabled={busy || (!recording && props.disabled)}
      icon={recording ? "stop.fill" : "mic"}
      busy={busy}
      onPress={
        recording
          ? props.onStop
          : openSettings
            ? () => {
                props.onCancel();
                void Linking.openSettings().catch(() => {});
              }
            : props.onStart
      }
    />
  );
}

export function ComposerDictationStartAction({
  ref,
  ...props
}: {
  readonly ref?: Ref<ViewInstance>;
  readonly size?: "regular" | "large";
  readonly inPill?: boolean;
  readonly state: VoiceInputState;
  readonly isAvailable: boolean;
  readonly disabled?: boolean;
  readonly onStart: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  if (!props.isAvailable) return null;
  const openSettings = props.state.phase === "error" && props.state.errorAction === "settings";
  const accessibilityLabel = openSettings ? gt`Open microphone settings` : gt`Start dictation`;
  const onPress = openSettings
    ? () => {
        props.onCancel();
        void Linking.openSettings().catch(() => {});
      }
    : props.onStart;
  if (props.inPill) {
    return (
      <ComposerSendPillSlot
        ref={ref}
        size={props.size}
        accessibilityLabel={accessibilityLabel}
        disabled={props.disabled}
        kind="mic"
        icon="mic"
        onPress={onPress}
      />
    );
  }
  return (
    <VoiceActionButton
      ref={ref}
      size={props.size}
      accessibilityLabel={accessibilityLabel}
      disabled={props.disabled}
      icon="mic"
      onPress={onPress}
    />
  );
}

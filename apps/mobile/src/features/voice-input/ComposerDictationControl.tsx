import type { VoiceInputErrorCode, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { useGT } from "gt-react-native";
import { memo, useEffect, useEffectEvent, useState } from "react";
import { Linking, Pressable, View, type LayoutChangeEvent } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";

const WAVEFORM_BAR_HEIGHT = 32;
const WAVEFORM_MIN_BAR_HEIGHT = 2;
const WAVEFORM_BAR_SPACING = 5;
const WAVEFORM_TIMING = {
  duration: 100,
  easing: Easing.out(Easing.quad),
  reduceMotion: ReduceMotion.System,
} as const;

const WaveformBar = memo(function WaveformBar(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly sampleIndex: number;
  readonly height?: number;
}) {
  const { audioLevels, sampleIndex } = props;
  const height = props.height ?? WAVEFORM_BAR_HEIGHT;
  const animatedStyle = useAnimatedStyle(() => {
    const level = audioLevels.value[sampleIndex] ?? 0;
    return {
      opacity: withTiming(0.22 + level * 0.78, WAVEFORM_TIMING),
      transform: [
        {
          scaleY: withTiming(
            (WAVEFORM_MIN_BAR_HEIGHT + level * (height - WAVEFORM_MIN_BAR_HEIGHT)) / height,
            WAVEFORM_TIMING,
          ),
        },
      ],
    };
  });

  return (
    <Animated.View
      className="w-0.5 rounded-full bg-foreground"
      style={[{ height }, animatedStyle]}
    />
  );
});

const COMPACT_WAVEFORM_BAR_COUNT = 8;
const COMPACT_WAVEFORM_BAR_HEIGHT = 14;

export const CompactVoiceWaveform = memo(function CompactVoiceWaveform(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row items-center gap-0.5"
      style={{ height: COMPACT_WAVEFORM_BAR_HEIGHT }}
    >
      {Array.from({ length: COMPACT_WAVEFORM_BAR_COUNT }, (_, index) => (
        <WaveformBar
          key={index}
          audioLevels={props.audioLevels}
          height={COMPACT_WAVEFORM_BAR_HEIGHT}
          sampleIndex={VOICE_WAVEFORM_SAMPLE_COUNT - COMPACT_WAVEFORM_BAR_COUNT + index}
        />
      ))}
    </View>
  );
});

export const VoiceWaveform = memo(function VoiceWaveform(props: {
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
  readonly height?: number;
}) {
  const height = Math.max(
    WAVEFORM_MIN_BAR_HEIGHT,
    Math.min(WAVEFORM_BAR_HEIGHT, props.height ?? WAVEFORM_BAR_HEIGHT),
  );
  const [barCount, setBarCount] = useState(0);
  const handleLayout = (event: LayoutChangeEvent) => {
    setBarCount(
      Math.max(
        1,
        Math.min(
          VOICE_WAVEFORM_SAMPLE_COUNT,
          Math.floor(event.nativeEvent.layout.width / WAVEFORM_BAR_SPACING),
        ),
      ),
    );
  };

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="min-w-0 flex-1 flex-row items-center justify-between overflow-hidden"
      style={{ height }}
      onLayout={handleLayout}
    >
      {Array.from({ length: barCount }, (_, index) => (
        <WaveformBar
          key={index}
          audioLevels={props.audioLevels}
          height={height}
          sampleIndex={VOICE_WAVEFORM_SAMPLE_COUNT - barCount + index}
        />
      ))}
    </View>
  );
});

function VoiceActionButton(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly icon: AppSymbolName;
  readonly loading?: boolean;
  readonly onPress: () => void;
}) {
  const { scale } = useAndroidControlSizing();
  const loading = props.loading === true;
  const iconSize = Math.round((props.size === "large" ? 24 : 20) * scale);

  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ busy: props.loading, disabled: props.disabled && !loading }}
      className={cn(
        "size-[44px] shrink-0 items-center justify-center",
        !props.disabled && "active:opacity-70",
      )}
      // A busy control stays enabled for screen readers so focus can rest on it; presses still no-op.
      disabled={props.disabled && !loading}
      onPress={props.disabled ? undefined : props.onPress}
      style={{ opacity: props.disabled && !props.loading ? 0.4 : 1 }}
    >
      {props.loading ? (
        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      ) : (
        <SymbolView
          name={props.icon}
          size={iconSize}
          tintColorClassName="accent-icon"
          type="monochrome"
        />
      )}
    </Pressable>
  );
}

const NO_SPEECH_NOTE_MS = 2_500;

/**
 * What a failed dictation has to say. Silence is not a failure: it is a quiet note that clears
 * itself. `floating` gives the row its own surface for use above the composer, so it adds no height.
 */
export function ComposerDictationError(props: {
  readonly error: string | null;
  readonly code?: VoiceInputErrorCode | undefined;
  readonly floating?: boolean;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const heardNothing = props.error !== null && props.code === "no-speech";
  const dismiss = useEffectEvent(props.onDismiss);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer clears the "no speech" note
  useEffect(() => {
    if (!heardNothing) return;
    const timer = setTimeout(dismiss, NO_SPEECH_NOTE_MS);
    return () => clearTimeout(timer);
  }, [heardNothing]);
  if (!props.error) return null;
  return (
    <View
      className={cn(
        "min-w-0 flex-row items-center gap-2 px-4 py-3",
        props.floating && "rounded-3xl border border-border bg-card",
      )}
    >
      <Text
        accessibilityLiveRegion="polite"
        accessibilityRole={heardNothing ? undefined : "alert"}
        className={cn(
          "min-w-0 flex-1 text-sm",
          heardNothing ? "text-foreground-muted" : "text-danger-foreground",
        )}
      >
        {props.error}
      </Text>
      {heardNothing ? null : (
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
      )}
    </View>
  );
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
    <VoiceActionButton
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
      loading={busy}
      onPress={
        recording
          ? props.onStop
          : openSettings
            ? () => {
                props.onCancel();
                void Linking.openSettings();
              }
            : props.onStart
      }
    />
  );
}

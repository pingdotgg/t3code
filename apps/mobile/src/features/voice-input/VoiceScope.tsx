import {
  formatVoiceElapsed,
  projectVoiceRibbon,
  voiceRibbonSvgPath,
  type VoiceInputPhase,
} from "@t3tools/client-runtime/voice-input";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { AppText } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useReduceMotionEnabled } from "../../lib/appState";
import type { VoiceInputMeter } from "./voiceInputMetering";

export type VoiceWaveformProps = {
  readonly audioLevels: VoiceInputMeter;
  readonly phase: VoiceInputPhase;
};

const COMPACT_WIDTH = 38;
const TWEEN_DURATION_MS = 85;
const MIN_PHASE_STEP = 0.08;
const ENERGY_PHASE_STEP = 0.48;

type RibbonFrame = {
  readonly history: readonly number[];
  readonly phase: number;
};

function lerpHistory(from: readonly number[], to: readonly number[], t: number): readonly number[] {
  const clamped = Math.min(1, Math.max(0, t));
  if (clamped >= 1 || from.length !== to.length) return to;
  return to.map((value, index) => {
    const start = from[index] ?? 0;
    return start + (value - start) * clamped;
  });
}

export function VoiceScope({
  audioLevels,
  phase,
  compact,
}: VoiceWaveformProps & { readonly compact?: boolean }) {
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const reduced = useReduceMotionEnabled();
  const { colors } = useControlTheme();
  const preparing = phase === "preparing";
  const processing = phase === "transcribing" || phase === "post-processing";

  const [frame, setFrame] = useState<RibbonFrame>(() => ({
    history: audioLevels.getSnapshot(),
    phase: 0,
  }));
  const animRef = useRef({
    fromHistory: audioLevels.getSnapshot(),
    toHistory: audioLevels.getSnapshot(),
    fromPhase: 0,
    toPhase: 0,
    startTime: 0,
    rafId: null as number | null,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external VoiceInputMeter ticks and runs a bounded 85ms interpolation only while new audio arrives
  useEffect(() => {
    const stopRaf = () => {
      if (animRef.current.rafId !== null) {
        cancelAnimationFrame(animRef.current.rafId);
        animRef.current.rafId = null;
      }
    };

    const syncImmediate = () => {
      stopRaf();
      const snapshot = audioLevels.getSnapshot();
      animRef.current.fromHistory = snapshot;
      animRef.current.toHistory = snapshot;
      animRef.current.fromPhase = animRef.current.toPhase;
      setFrame({ history: snapshot, phase: animRef.current.toPhase });
    };

    syncImmediate();

    if (phase === "preparing" && !reduced) {
      let lastTime = Date.now();
      const breathe = () => {
        const now = Date.now();
        const dt = Math.min(50, Math.max(0, now - lastTime));
        lastTime = now;
        const nextPhase = animRef.current.toPhase + dt * 0.0024;
        animRef.current.fromPhase = nextPhase;
        animRef.current.toPhase = nextPhase;
        setFrame({ history: animRef.current.toHistory, phase: nextPhase });
        animRef.current.rafId = requestAnimationFrame(breathe);
      };
      animRef.current.rafId = requestAnimationFrame(breathe);
    }

    const unsubscribe = audioLevels.subscribe(() => {
      const next = audioLevels.getSnapshot();
      if (reduced || phase !== "recording") {
        syncImmediate();
        return;
      }

      const now = Date.now();
      const state = animRef.current;
      const elapsed =
        state.startTime > 0 ? Math.min(1, (now - state.startTime) / TWEEN_DURATION_MS) : 1;
      const currentHistory = lerpHistory(state.fromHistory, state.toHistory, elapsed);
      const currentPhase = state.fromPhase + (state.toPhase - state.fromPhase) * elapsed;

      const live = next[next.length - 1] ?? 0;
      const phaseDelta = live > 0.03 ? MIN_PHASE_STEP + live * ENERGY_PHASE_STEP : 0;

      state.fromHistory = currentHistory;
      state.toHistory = next;
      state.fromPhase = currentPhase;
      state.toPhase = currentPhase + phaseDelta;
      state.startTime = now;

      if (state.rafId === null) {
        const tick = () => {
          const t = Math.min(1, (Date.now() - state.startTime) / TWEEN_DURATION_MS);
          const eased = 1 - (1 - t) * (1 - t);
          setFrame({
            history: lerpHistory(state.fromHistory, state.toHistory, eased),
            phase: state.fromPhase + (state.toPhase - state.fromPhase) * t,
          });
          if (t < 1) {
            state.rafId = requestAnimationFrame(tick);
          } else {
            state.rafId = null;
          }
        };
        state.rafId = requestAnimationFrame(tick);
      }
    });

    return () => {
      stopRaf();
      unsubscribe();
    };
  }, [audioLevels, phase, reduced]);

  const width = compact ? COMPACT_WIDTH : measuredWidth;
  const height = compact ? 14 : 22;

  const primaryColor = preparing
    ? colors["--color-foreground-muted"]
    : processing
      ? colors["--color-primary"]
      : colors["--color-foreground"];

  const secondaryColor = processing
    ? colors["--color-foreground-muted"]
    : colors["--color-primary"];
  const primaryStroke = compact ? 1.35 : 1.65;
  const secondaryStroke = compact ? 1.15 : 1.45;

  const ribbon =
    width > 0
      ? projectVoiceRibbon(frame.history, width, height, frame.phase, {
          reducedMotion: reduced,
          processing,
          preparing,
          compact: Boolean(compact),
        })
      : null;

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      className={compact ? "justify-center" : "min-w-0 flex-1 justify-center overflow-hidden"}
      style={compact ? { width, height } : { height }}
      onLayout={compact ? undefined : (event) => setMeasuredWidth(event.nativeEvent.layout.width)}
    >
      {ribbon && width > 0 ? (
        <Svg width={width} height={height}>
          {ribbon.secondaryOpacity > 0 ? (
            <Path
              d={voiceRibbonSvgPath(ribbon.secondary)}
              stroke={secondaryColor}
              strokeOpacity={ribbon.secondaryOpacity}
              strokeWidth={secondaryStroke}
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
          ) : null}
          <Path
            d={voiceRibbonSvgPath(ribbon.primary)}
            stroke={primaryColor}
            strokeOpacity={ribbon.primaryOpacity}
            strokeWidth={primaryStroke}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </Svg>
      ) : null}
    </View>
  );
}

export function VoiceClock({
  audioLevels,
  phase,
  captureConfirmed,
}: VoiceWaveformProps & {
  readonly captureConfirmed: boolean;
}) {
  const seconds = useSyncExternalStore(audioLevels.subscribeClock, audioLevels.getSeconds);
  const { colorScheme, colors } = useControlTheme();
  const dot = captureConfirmed
    ? colorScheme === "dark"
      ? "#FF665B"
      : "#D43B31"
    : colors["--color-foreground-muted"];
  const preparing = phase === "preparing";
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row items-center gap-1"
      style={preparing ? { opacity: 0.42 } : undefined}
    >
      {phase === "recording" || preparing ? (
        <View className="size-[5px] rounded-full" style={{ backgroundColor: dot }} />
      ) : null}
      <AppText
        className="min-w-[38px] font-mono text-2xs tabular-nums"
        style={{ fontWeight: "500" }}
        maxFontSizeMultiplier={1.2}
        numberOfLines={1}
      >
        {formatVoiceElapsed(seconds)}
      </AppText>
    </View>
  );
}

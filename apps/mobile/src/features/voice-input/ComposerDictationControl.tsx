import type { VoiceInputErrorCode, VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { use, useEffect, useRef, type ReactNode } from "react";
import { AccessibilityInfo, Linking, Platform, Pressable, View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";

import { ComposerSurface } from "../../components/ComposerSurface";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { VoiceClock, VoiceScope, type VoiceWaveformProps } from "./VoiceScope";
import { voiceInputAtom } from "./VoiceInputProvider";

const ENTERING = FadeIn.duration(200).reduceMotion(ReduceMotion.System);
const EXITING = FadeOut.duration(140).reduceMotion(ReduceMotion.System);

export function CompactVoiceWaveform(props: VoiceWaveformProps) {
  return <VoiceScope {...props} compact />;
}

export function VoiceWaveform(props: VoiceWaveformProps) {
  return <VoiceScope {...props} />;
}

export function ComposerDictationLevelPill(
  props: VoiceWaveformProps & {
    readonly captureConfirmed: boolean;
    readonly statusLabel: string | null;
    readonly onCancel?: () => void;
    readonly accessory?: ReactNode;
  },
) {
  const gt = useGT();
  const hasAccessory = props.accessory !== undefined && props.accessory !== null;
  const interactive = hasAccessory || !!props.onCancel;
  const preparing = props.phase === "preparing";
  const processing = props.phase === "transcribing" || props.phase === "post-processing";
  const showStatusLabel = processing && !!props.statusLabel;
  return (
    <Animated.View
      entering={ENTERING}
      exiting={EXITING}
      pointerEvents={interactive ? "box-none" : "none"}
      className="items-center"
    >
      <ComposerSurface
        animateLayout={false}
        style={{
          borderRadius: 22,
          borderCurve: "circular",
          paddingLeft: props.onCancel ? 7 : 16,
          paddingRight: hasAccessory ? 7 : 16,
        }}
      >
        <View className="flex-row items-center" style={{ height: 44 }}>
          {props.onCancel ? (
            <Pressable
              accessibilityLabel={gt`Cancel dictation`}
              accessibilityRole="button"
              className="items-center justify-center rounded-full active:opacity-70"
              hitSlop={7}
              style={{ width: 30, height: 30, marginRight: 4 }}
              onPress={props.onCancel}
            >
              <SymbolView
                name="xmark"
                size={13}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          ) : null}
          <View
            pointerEvents="none"
            className="flex-row items-center gap-1.5"
            style={{ height: 44, width: hasAccessory ? 148 : showStatusLabel ? 210 : 184 }}
          >
            <VoiceClock
              audioLevels={props.audioLevels}
              phase={props.phase}
              captureConfirmed={props.captureConfirmed}
            />
            <VoiceWaveform audioLevels={props.audioLevels} phase={props.phase} />
            {showStatusLabel ? (
              <Text numberOfLines={1} className="max-w-[118px] text-xs">
                {props.statusLabel}
              </Text>
            ) : null}
          </View>
          {hasAccessory ? (
            <View
              pointerEvents={preparing ? "none" : "auto"}
              className="flex-row items-center"
              style={preparing ? { opacity: 0.42 } : undefined}
            >
              <View
                className="w-px bg-border"
                style={{ height: 16, marginLeft: 12, marginRight: 8 }}
              />
              {props.accessory}
            </View>
          ) : null}
        </View>
      </ComposerSurface>
    </Animated.View>
  );
}

function VoiceActionButton(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly icon: AppSymbolName;
  readonly loading?: boolean;
  readonly onPress: () => void;
  readonly onCancel?: (() => void) | undefined;
}) {
  const { scale } = useAndroidControlSizing();
  const gt = useGT();
  const loading = props.loading === true;
  const touchIcon = useRef<AppSymbolName | null>(null);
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
      accessibilityActions={
        props.onCancel ? [{ name: "cancel", label: gt`Cancel dictation` }] : undefined
      }
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "cancel") props.onCancel?.();
      }}
      onLongPress={props.onCancel}
      disabled={props.disabled && !loading}
      onTouchStart={() => {
        touchIcon.current = props.disabled ? null : props.icon;
      }}
      onPress={(event) => {
        // Keep the native button focused, but never let a cancelled Stop gesture start the mic.
        if (typeof event.nativeEvent.identifier === "number" && touchIcon.current !== props.icon)
          return;
        if (!props.disabled) props.onPress();
      }}
      style={{ opacity: props.disabled && !props.loading ? 0.4 : 1 }}
    >
      {props.loading ? (
        <SymbolView name="ellipsis" size={iconSize} tintColorClassName="accent-icon-muted" />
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
  const { session } = useAtomValue(voiceInputAtom);
  const note = heardNothing ? props.error : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notify the session and VoiceOver when the note first becomes visible
  useEffect(() => {
    if (note === null || !session.showSilenceNote()) return;
    // Live regions reach TalkBack; VoiceOver needs an explicit announcement.
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(note);
  }, [note, session]);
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
 * and a static busy glyph while preparing or finishing.
 */
export function ComposerDictationButton(props: {
  readonly size?: "regular" | "large";
  readonly state: VoiceInputState;
  readonly statusLabel: string | null;
  readonly rawAudio?: boolean;
  readonly isAvailable: boolean;
  readonly disabled?: boolean;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const phase = props.state.phase;
  if (!props.isAvailable) {
    if (phase !== "error" || props.state.errorCode === "no-speech") return null;
    const closeInspectorSheet = use(InspectorSheetContext);
    const openVoice = () => navigation.navigate("SettingsVoice");
    return (
      <VoiceActionButton
        size={props.size}
        accessibilityLabel={gt`Voice`}
        icon="gearshape"
        onPress={closeInspectorSheet ? () => closeInspectorSheet(openVoice) : openVoice}
      />
    );
  }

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
              : props.rawAudio
                ? gt`Raw audio`
                : gt`Start dictation`
      }
      disabled={busy || (!recording && props.disabled)}
      icon={recording ? "stop.fill" : "mic"}
      loading={busy}
      onCancel={busy || recording ? props.onCancel : undefined}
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

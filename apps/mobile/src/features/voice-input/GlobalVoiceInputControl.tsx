import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Linking, Platform, Pressable, useWindowDimensions, View } from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { CompactVoiceWaveform, ComposerDictationError } from "./ComposerDictationControl";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";

const PILL_HEIGHT = 36;
const ERROR_MAX_WIDTH = 280;
const IOS_BOTTOM_CHROME_CLEARANCE = 64;
const ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);

export function GlobalVoiceInputControl(props: { readonly children: ReactNode }) {
  const voice = useGlobalVoiceInput();
  const resolveMessage = useMessages();
  const visible =
    resolveVoiceComposerPresentation(voice.state, resolveMessage).statusLabel !== null &&
    (!voice.ownerFocused || voice.captureInterrupted);
  const pill = visible ? <EdgeDictationPill /> : null;
  return (
    <>
      <View className="flex-1">{props.children}</View>
      {pill && !voice.ownerFocused && Platform.OS === "ios" ? (
        <FullWindowOverlay>{pill}</FullWindowOverlay>
      ) : (
        pill
      )}
    </>
  );
}

/**
 * While the draft being dictated into is off screen: its level and Stop, or a spinner while the
 * transcript is on its way. Tapping the level returns to the draft. An error names the draft and
 * offers retry and dismiss.
 */
function EdgeDictationPill() {
  const voice = useGlobalVoiceInput();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { fabClearance } = useAndroidControlSizing();
  const gt = useGT();
  const resolveMessage = useMessages();
  const presentation = resolveVoiceComposerPresentation(voice.state, resolveMessage);
  const phase = voice.state.phase;
  const isError = phase === "error";
  const openSettings = isError && voice.state.errorAction === "settings";
  const label = voice.label ?? gt({ context: "noun, the draft being dictated into" })`Draft`;

  const bottom =
    Platform.OS === "android"
      ? insets.bottom + fabClearance + 16
      : Math.max(insets.bottom, 12) + IOS_BOTTOM_CHROME_CLEARANCE;

  const interruption = voice.captureInterrupted ? gt`Voice recording was interrupted.` : null;
  if (interruption && voice.ownerFocused) {
    return (
      <View
        pointerEvents="none"
        className="absolute inset-x-4 items-center"
        style={{ top: insets.top + 12 }}
      >
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          className="rounded-3xl border border-border bg-card px-4 py-3 text-sm text-danger-foreground"
        >
          {interruption}
        </Text>
      </View>
    );
  }

  if (isError && voice.state.errorCode === "no-speech") {
    return (
      <View pointerEvents="none" className="absolute inset-x-4 items-center" style={{ bottom }}>
        <ComposerDictationError
          floating
          error={voice.state.error}
          code={voice.state.errorCode}
          onDismiss={voice.cancel}
        />
      </View>
    );
  }

  return (
    <View pointerEvents="box-none" className="absolute inset-0">
      <Animated.View
        entering={ENTERING}
        className="absolute flex-row items-center gap-1 overflow-hidden rounded-l-full border border-r-0 border-border bg-card pl-1 pr-1.5 shadow-md shadow-black/10"
        style={{
          bottom,
          right: insets.right,
          height: PILL_HEIGHT,
          ...(isError || interruption
            ? { width: Math.min(width - insets.left - insets.right - 32, ERROR_MAX_WIDTH) }
            : null),
        }}
      >
        <Pressable
          accessibilityLabel={isError ? gt`Dismiss voice input error` : gt`Cancel dictation`}
          accessibilityRole="button"
          className="size-[30px] items-center justify-center active:opacity-70"
          onPress={voice.cancel}
        >
          <SymbolView
            name="xmark"
            size={13}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
        {isError ? (
          <>
            <Pressable
              accessibilityLabel={presentation.statusLabel ?? label}
              accessibilityRole="button"
              className="min-w-0 flex-1 justify-center self-stretch active:opacity-70"
              onPress={() => voice.session.openDraft()}
            >
              <Text className="text-xs text-danger-foreground" numberOfLines={1}>
                {presentation.statusLabel}
              </Text>
            </Pressable>
            {voice.isAvailable || openSettings ? (
              <Pressable
                accessibilityLabel={
                  openSettings ? gt`Open microphone settings` : gt`Retry dictation`
                }
                accessibilityRole="button"
                className="size-[30px] items-center justify-center active:opacity-70"
                onPress={() => {
                  if (!openSettings) {
                    void voice.session.retry();
                    return;
                  }
                  voice.cancel();
                  void Linking.openSettings();
                }}
              >
                <SymbolView name="mic" size={16} tintColorClassName="accent-icon" />
              </Pressable>
            ) : null}
          </>
        ) : (
          <>
            {/* The level is the whole face of the pill; the draft it records into is its label. */}
            <Pressable
              accessibilityLabel={interruption ?? label}
              accessibilityRole="button"
              className={
                interruption
                  ? "min-w-0 flex-1 justify-center self-stretch active:opacity-70"
                  : "h-[30px] justify-center px-2 active:opacity-70"
              }
              hitSlop={{ top: 6, bottom: 6, left: 6 }}
              onPress={() => voice.session.openDraft()}
            >
              {interruption ? (
                <Text
                  accessibilityLiveRegion="polite"
                  className="text-xs text-danger-foreground"
                  numberOfLines={1}
                >
                  {interruption}
                </Text>
              ) : (
                <CompactVoiceWaveform audioLevels={voice.audioLevels} />
              )}
            </Pressable>
            {phase === "recording" ? (
              <Pressable
                accessibilityLabel={gt`Stop voice input`}
                accessibilityRole="button"
                className="size-[30px] items-center justify-center active:opacity-70"
                onPress={voice.stop}
              >
                <SymbolView name="stop.fill" size={14} tintColorClassName="accent-icon" />
              </Pressable>
            ) : (
              <View
                accessibilityLabel={presentation.statusLabel ?? undefined}
                className="size-[30px] items-center justify-center"
              >
                <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              </View>
            )}
          </>
        )}
      </Animated.View>
    </View>
  );
}

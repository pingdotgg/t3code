import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Dimensions,
  Linking,
  Platform,
  Pressable,
  useWindowDimensions,
  View,
  type ViewInstance,
} from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { CompactVoiceWaveform, ComposerDictationError } from "./ComposerDictationControl";
import { MarkupPenIcon } from "../files/scrawl/DictationMarkupOverlay";
import type { MarkupInkTool } from "../files/scrawl/dictationMarkup";
import {
  dictationMarkupStore,
  useDictationMarkupState,
} from "../files/scrawl/dictationMarkupStore";
import { VoiceClock } from "./VoiceScope";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";

const PILL_HEIGHT = 44;
const ERROR_MAX_WIDTH = 280;
const IOS_BOTTOM_CHROME_CLEARANCE = 64;
const ENTERING = FadeIn.duration(160).reduceMotion(ReduceMotion.System);

export function GlobalVoiceInputControl(props: { readonly children: ReactNode }) {
  const voice = useGlobalVoiceInput();
  const resolveMessage = useMessages();
  const { statusLabel } = resolveVoiceComposerPresentation(
    voice.state,
    resolveMessage,
    voice.rawAudio,
  );
  const visible = statusLabel !== null && !voice.ownerFocused;
  const announcement =
    voice.isBusy && (voice.state.phase !== "recording" || voice.captureConfirmed)
      ? statusLabel
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announce each phase once across composer and edge transitions
  useEffect(() => {
    if (announcement) AccessibilityInfo.announceForAccessibility(announcement);
  }, [announcement]);
  const pill = visible ? <EdgeDictationPill statusLabel={statusLabel} /> : null;
  return (
    <>
      <View className="flex-1">{props.children}</View>
      {pill && Platform.OS === "ios" ? <FullWindowOverlay>{pill}</FullWindowOverlay> : pill}
    </>
  );
}

/**
 * While the draft being dictated into is off screen: its level and Stop, or the status while the
 * transcript is on its way. Tapping the level returns to the draft. An error names the draft and
 * offers retry and dismiss.
 */
function EdgeDictationPill({ statusLabel }: { readonly statusLabel: string }) {
  const voice = useGlobalVoiceInput();
  const markup = useDictationMarkupState();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { fabClearance } = useAndroidControlSizing();
  const gt = useGT();
  const markupAnchorRef = useRef<ViewInstance>(null);
  const phase = voice.state.phase;
  const isError = phase === "error";
  const openSettings = isError && voice.state.errorAction === "settings";
  const label = voice.label ?? gt({ context: "noun, the draft being dictated into" })`Draft`;
  const showMarkupControls =
    phase === "recording" &&
    !voice.rawAudio &&
    voice.ownerKey !== null &&
    markup.ownerKey === voice.ownerKey &&
    markup.canCapture;
  const activeMarkupTool = showMarkupControls ? markup.activeTool : null;
  const toggleMarkupTool = (tool: MarkupInkTool) => {
    const ownerKey = voice.ownerKey;
    if (!ownerKey) return;
    const node = markupAnchorRef.current;
    if (!node) {
      dictationMarkupStore.toggleTool(ownerKey, tool, bottom + PILL_HEIGHT + 6);
      return;
    }
    node.measureInWindow((_x, y, _w, h) => {
      const win = Dimensions.get("window");
      dictationMarkupStore.toggleTool(
        ownerKey,
        tool,
        h > 0 ? Math.max(0, win.height - y + 6) : bottom + PILL_HEIGHT + 6,
      );
    });
  };

  const bottom =
    Platform.OS === "android"
      ? insets.bottom + fabClearance + 16
      : Math.max(insets.bottom, 12) + IOS_BOTTOM_CHROME_CLEARANCE;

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
      <View
        ref={markupAnchorRef}
        collapsable={false}
        pointerEvents="box-none"
        className="absolute flex-row items-center gap-2"
        style={{ bottom, right: insets.right }}
      >
        <Animated.View
          entering={ENTERING}
          className="flex-row items-center gap-1 overflow-hidden rounded-l-full border border-r-0 border-border bg-card shadow-md shadow-black/10"
          style={{
            height: PILL_HEIGHT,
            paddingLeft: 7,
            paddingRight: 7,
            maxWidth: width - insets.left - insets.right - 16,
            ...(isError
              ? { width: Math.min(width - insets.left - insets.right - 32, ERROR_MAX_WIDTH) }
              : null),
          }}
        >
          <Pressable
            accessibilityLabel={isError ? gt`Dismiss voice input error` : gt`Cancel dictation`}
            accessibilityRole="button"
            className="items-center justify-center rounded-full active:opacity-70"
            hitSlop={{ top: 7, bottom: 7, left: 7, right: 2 }}
            style={{ width: 30, height: 30 }}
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
                accessibilityLabel={statusLabel}
                accessibilityRole="button"
                className="min-w-0 flex-1 justify-center self-stretch active:opacity-70"
                onPress={() => voice.session.openDraft()}
              >
                <Text className="text-xs text-danger-foreground" numberOfLines={1}>
                  {statusLabel}
                </Text>
              </Pressable>
              {voice.canRetry || openSettings ? (
                <Pressable
                  accessibilityLabel={
                    openSettings
                      ? gt`Open microphone settings`
                      : voice.rawAudio
                        ? gt`Retry`
                        : gt`Retry dictation`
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
                accessibilityLabel={label}
                accessibilityRole="button"
                className="h-[30px] min-w-0 shrink flex-row items-center gap-1.5 px-1 active:opacity-70"
                hitSlop={{ top: 6, bottom: 6 }}
                onPress={() => voice.session.openDraft()}
              >
                <VoiceClock
                  audioLevels={voice.audioLevels}
                  phase={phase}
                  captureConfirmed={voice.captureConfirmed}
                />
                <CompactVoiceWaveform audioLevels={voice.audioLevels} phase={phase} />
              </Pressable>
              {showMarkupControls ? (
                <Pressable
                  accessibilityLabel={gt`Draw freehand`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: activeMarkupTool === "pen" }}
                  hitSlop={{ top: 7, bottom: 7, left: 4, right: 2 }}
                  className={
                    activeMarkupTool === "pen"
                      ? "items-center justify-center rounded-full bg-primary active:opacity-70"
                      : "items-center justify-center rounded-full active:opacity-70"
                  }
                  style={{ width: 30, height: 30 }}
                  onPress={() => toggleMarkupTool("pen")}
                >
                  <MarkupPenIcon
                    size={14}
                    colorClassName={
                      activeMarkupTool === "pen" ? "accent-primary-foreground" : "accent-icon"
                    }
                  />
                </Pressable>
              ) : null}
              {phase === "recording" ? (
                <Pressable
                  accessibilityLabel={gt`Stop voice input`}
                  accessibilityRole="button"
                  hitSlop={{ top: 7, bottom: 7, left: 2, right: 7 }}
                  className="items-center justify-center rounded-full active:opacity-70"
                  style={{ width: 30, height: 30 }}
                  onPress={voice.stop}
                >
                  <SymbolView name="stop.fill" size={14} tintColorClassName="accent-icon" />
                </Pressable>
              ) : (
                <Text className="shrink pr-2 text-xs" numberOfLines={1}>
                  {statusLabel}
                </Text>
              )}
            </>
          )}
        </Animated.View>
      </View>
    </View>
  );
}

import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, type RefObject } from "react";
import { Linking, Pressable, View, type ViewInstance } from "react-native";

import { ComposerSurface, useComposerBottomInset } from "../../../components/ComposerSurface";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import { IconButton } from "../../../components/ui/IconButton";
import { deriveBottomControlInsets } from "../../../lib/reserved-regions";
import { useNativeColumnLayoutMetrics } from "../../../native/native-layout-metrics";
import {
  ComposerDictationError,
  ComposerDictationLevelPill,
} from "../../voice-input/ComposerDictationControl";
import type { useScrawlDictation } from "../../voice-input/useScrawlDictation";
import { resolveVoiceComposerPresentation } from "../../voice-input/voiceInputPresentation";
import { MarkupPenIcon } from "./DictationMarkupOverlay";

export function ScrawlControls(props: {
  readonly voice: ReturnType<typeof useScrawlDictation>;
  readonly frameRef: RefObject<ViewInstance | null>;
  readonly sending: boolean;
  readonly drawing: boolean;
  readonly notice: string | null;
  readonly onStart: () => void;
  readonly onRetry?: (() => void) | undefined;
  readonly onDismiss: () => void;
  readonly onTogglePen: (canvasBottom: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { voice, sending, drawing } = props;
  const { phase, error, errorAction } = voice.state;
  const pill = useRef<ViewInstance>(null);
  const bounds = deriveBottomControlInsets(useNativeColumnLayoutMetrics());
  const bottom = Math.max(bounds.bottom, useComposerBottomInset()) + 10;
  const busy = voice.isBusy || sending;
  const settings = errorAction === "settings";

  const togglePen = () => {
    const frame = props.frameRef.current;
    const node = pill.current;
    if (drawing || !frame || !node) return props.onTogglePen(bottom + 44 + 6);
    node.measureInWindow((_x, y, _width, height) => {
      frame.measureInWindow((_left, top, _w, frameHeight) => {
        if (node !== pill.current || frame !== props.frameRef.current) return;
        props.onTogglePen(
          height > 0 && frameHeight > 0 ? Math.max(0, top + frameHeight - y + 6) : bottom + 44 + 6,
        );
      });
    });
  };

  return (
    <View
      pointerEvents="box-none"
      className={busy ? "absolute items-center gap-2" : "absolute items-end gap-2"}
      style={{ left: bounds.left + 12, right: bounds.right + 12, bottom }}
    >
      {props.notice ? (
        <View className="max-w-full flex-row items-center gap-2 rounded-2xl border border-border bg-card px-4 py-2">
          <AppText accessibilityRole="alert" className="shrink text-sm">
            {props.notice}
          </AppText>
          {props.onRetry ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Retry`}
              className="min-h-[44px] justify-center px-2 active:opacity-60"
              onPress={props.onRetry}
            >
              <AppText className="text-sm font-t3-medium text-primary">{gt`Retry`}</AppText>
            </Pressable>
          ) : null}
          <IconButton
            minimumSize={44}
            icon="xmark"
            accessibilityLabel={gt`Dismiss`}
            onPress={props.onDismiss}
          />
        </View>
      ) : null}
      {error ? (
        <View className="self-stretch">
          <ComposerDictationError
            floating
            error={error}
            code={voice.state.errorCode}
            onDismiss={voice.cancel}
          />
        </View>
      ) : null}
      {busy ? (
        <View ref={pill} collapsable={false} pointerEvents="box-none">
          <ComposerDictationLevelPill
            audioLevels={voice.audioLevels}
            phase={phase}
            captureConfirmed={voice.captureConfirmed}
            statusLabel={
              sending
                ? m(msg("Sending…"))
                : resolveVoiceComposerPresentation(voice.state, m).statusLabel
            }
            onCancel={sending ? undefined : voice.cancel}
            accessory={
              (phase === "preparing" || phase === "recording") && !sending ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Draw freehand`}
                    accessibilityState={{ selected: drawing }}
                    hitSlop={{ top: 7, bottom: 7, left: 4, right: 2 }}
                    className={
                      drawing
                        ? "items-center justify-center rounded-full bg-primary active:opacity-70"
                        : "items-center justify-center rounded-full active:opacity-70"
                    }
                    style={{ width: 30, height: 30, marginRight: 4 }}
                    onPress={togglePen}
                  >
                    <MarkupPenIcon
                      size={14}
                      colorClassName={drawing ? "accent-primary-foreground" : "accent-icon"}
                    />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Stop voice input`}
                    hitSlop={{ top: 7, bottom: 7, left: 2, right: 7 }}
                    className="items-center justify-center rounded-full active:opacity-70"
                    style={{ width: 30, height: 30 }}
                    onPress={phase === "preparing" ? voice.cancel : voice.stop}
                  >
                    <SymbolView
                      name="stop.fill"
                      size={14}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                    />
                  </Pressable>
                </>
              ) : undefined
            }
          />
        </View>
      ) : (
        <ComposerSurface
          animateLayout={false}
          style={{ borderRadius: 22, borderCurve: "circular", width: 44, height: 44 }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              settings
                ? gt`Open microphone settings`
                : !voice.isAvailable
                  ? gt`Voice settings`
                  : gt`Record narration`
            }
            className="items-center justify-center rounded-full active:opacity-70"
            style={{ width: 44, height: 44 }}
            onPress={() => {
              if (settings) {
                voice.cancel();
                void Linking.openSettings();
              } else if (!voice.isAvailable) {
                navigation.navigate("SettingsVoice");
              } else {
                props.onStart();
              }
            }}
          >
            <SymbolView
              name={settings || !voice.isAvailable ? "gearshape" : "mic"}
              size={20}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
          </Pressable>
        </ComposerSurface>
      )}
    </View>
  );
}

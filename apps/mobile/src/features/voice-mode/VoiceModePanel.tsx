import {
  VOICE_MODE_PAUSE_REASONS,
  type VoiceModeController,
  type VoiceModeState,
} from "@t3tools/client-runtime/voice-mode";
import { useGT, useMessages } from "gt-react-native";
import { useEffect } from "react";
import { AccessibilityInfo, Platform, Pressable, View } from "react-native";
import type { SharedValue } from "react-native-reanimated";

import { ComposerSurface } from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { CompactVoiceWaveform } from "../voice-input/ComposerDictationControl";
import {
  voiceModeButtonPress,
  voiceModePanelActions,
  voiceModeUnsentTranscript,
  type VoiceModePanelAction,
} from "./voiceModePresentation";

/** Takes the composer's primary action slot while the draft is empty: starts or ends Voice Mode. */
export function VoiceModeStartButton(props: {
  readonly size?: "regular" | "large";
  readonly active: boolean;
  /** Why Voice Mode cannot start here; pressing explains it instead of starting. */
  readonly unavailableReason: string | null;
  readonly onStart: () => void;
  readonly onExit: () => void;
}) {
  const gt = useGT();
  const press = voiceModeButtonPress(props.active, props.unavailableReason);
  return (
    <ComposerActionButton
      size={props.size}
      accessibilityLabel={props.active ? gt`Exit Voice Mode` : gt`Start Voice Mode`}
      variant={props.active ? "danger" : "primary"}
      icon="waveform"
      onPress={() => {
        if (press === "exit") props.onExit();
        else if (press === "explain")
          Dialog.alert(gt`Voice Mode`, props.unavailableReason ?? undefined);
        else props.onStart();
      }}
    />
  );
}

function statusOf(state: Exclude<VoiceModeState, { phase: "off" }>, gt: ReturnType<typeof useGT>) {
  switch (state.phase) {
    case "starting":
      return gt`Starting the microphone…`;
    case "listening":
      return gt`Listening. Pause to send.`;
    case "finalizing":
      return gt`Transcribing…`;
    case "submitting":
      return gt`Sending…`;
    case "waiting":
      return gt`Waiting for the reply…`;
    case "speaking":
      return gt`Reading the reply aloud`;
    case "paused":
      return null;
  }
}

function PanelAction(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly iconOnly?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      className="h-9 shrink-0 flex-row items-center gap-1.5 rounded-full px-2.5 active:opacity-70"
      hitSlop={4}
      onPress={props.onPress}
    >
      <SymbolView name={props.icon} size={14} tintColorClassName="accent-icon" type="monochrome" />
      {props.iconOnly ? null : (
        <Text className="text-sm font-t3-medium text-foreground">{props.label}</Text>
      )}
    </Pressable>
  );
}

/**
 * What Voice Mode is doing, above the composer while a session lasts, with the one action that
 * fits each moment and a way out. It shows the microphone's level while it listens.
 */
export function VoiceModePanel(props: {
  readonly state: VoiceModeState;
  readonly controller: Pick<
    VoiceModeController,
    "finish" | "mute" | "stopReading" | "resume" | "end"
  >;
  readonly audioLevels: SharedValue<ReadonlyArray<number>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { state, controller } = props;
  const status =
    state.phase === "off"
      ? null
      : state.phase === "paused"
        ? m(VOICE_MODE_PAUSE_REASONS[state.reason])
        : statusOf(state, gt);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces each new status; live regions reach TalkBack, VoiceOver needs an explicit announcement
  useEffect(() => {
    if (status !== null && Platform.OS === "ios")
      AccessibilityInfo.announceForAccessibility(status);
  }, [status]);
  if (state.phase === "off") return null;
  const unsent = voiceModeUnsentTranscript(state);
  const transcript =
    unsent === null
      ? null
      : unsent.delivery === "unknown"
        ? gt`May not have been sent: ${{ transcript: unsent.text }}`
        : unsent.delivery === "sent"
          ? gt`Sent: ${{ transcript: unsent.text }}`
          : gt`Not sent: ${{ transcript: unsent.text }}`;
  const actions: Record<
    VoiceModePanelAction,
    { readonly label: string; readonly icon: AppSymbolName; readonly run: () => void }
  > = {
    "send-now": {
      label: gt({ context: "verb, sends what was said so far" })`Send now`,
      icon: "arrow.up",
      run: () => controller.finish(),
    },
    mute: {
      label: gt({ context: "verb, stops the microphone" })`Mute`,
      icon: "stop.fill",
      run: () => controller.mute(),
    },
    "stop-reading": {
      label: gt`Stop reading`,
      icon: "stop.fill",
      run: () => controller.stopReading(),
    },
    unmute: {
      label: gt({ context: "verb, turns the microphone back on" })`Unmute`,
      icon: "mic",
      run: () => void controller.resume(),
    },
    resume: {
      label: gt({ context: "verb, listens again" })`Resume`,
      icon: "mic",
      run: () => void controller.resume(),
    },
  };
  return (
    <View accessibilityLabel={gt`Voice Mode`} className="w-full">
      <ComposerSurface
        animateLayout={false}
        style={{ borderRadius: 20, borderCurve: "circular", paddingVertical: 8 }}
      >
        <View className="gap-1.5 px-3.5">
          <View className="min-w-0 flex-row items-center gap-2">
            <SymbolView
              name="waveform"
              size={15}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
            <Text
              accessibilityLiveRegion="polite"
              className="min-w-0 flex-1 text-sm text-foreground"
              numberOfLines={2}
            >
              {status}
            </Text>
            {state.phase === "listening" ? (
              <CompactVoiceWaveform audioLevels={props.audioLevels} />
            ) : null}
          </View>
          {transcript ? (
            <Text className="text-sm text-foreground-muted" numberOfLines={3} selectable>
              {transcript}
            </Text>
          ) : null}
          <View className="flex-row items-center justify-between gap-1">
            <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1">
              {voiceModePanelActions(state).map((action) => (
                <PanelAction
                  key={action}
                  label={actions[action].label}
                  icon={actions[action].icon}
                  onPress={actions[action].run}
                />
              ))}
            </View>
            <PanelAction
              label={gt`Exit Voice Mode`}
              icon="xmark"
              iconOnly
              onPress={() => controller.end()}
            />
          </View>
        </View>
      </ComposerSurface>
    </View>
  );
}

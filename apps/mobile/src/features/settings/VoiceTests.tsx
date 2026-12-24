import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useIsFocused } from "@react-navigation/native";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RowPressable } from "../../components/ui/RowPressable";
import { CompactVoiceWaveform } from "../voice-input/ComposerDictationControl";
import { playRecording } from "../voice-input/playRecording";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { voiceSpeechStatusAtom } from "../voice-input/voiceDestination";

const NOTHING = { start: 0, end: 0 };
const TEST_SECONDS = 10;

type Voice = ReturnType<typeof useVoiceInputController>;

/** One row that records, and says what it is doing. Tapping it again ends that. */
function VoiceTestRow(props: {
  readonly voice: Voice;
  readonly label: string;
  readonly hint: string;
  readonly recording: string;
  readonly finishing: string;
  readonly onStart: () => void;
}) {
  const gt = useGT();
  const { voice } = props;
  const { phase, error } = voice.state;
  const recording = phase === "recording";
  const finishing = phase === "transcribing" || phase === "post-processing";
  const label = recording
    ? props.recording
    : finishing
      ? props.finishing
      : phase === "preparing"
        ? gt`Opening microphone…`
        : props.label;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy: finishing, disabled: !voice.isAvailable }}
      disabled={!voice.isAvailable}
      className="bg-grouped-card"
      onPress={() => {
        if (recording) voice.stop();
        else if (finishing || phase === "preparing") voice.cancel();
        else props.onStart();
      }}
    >
      <ListRowLayout
        icon={recording ? "stop.fill" : "mic"}
        label={label}
        oneLine
        disabled={!voice.isAvailable}
        {...(phase === "error" && error
          ? { problem: error }
          : { description: recording ? gt`Tap to stop` : props.hint })}
        accessory={
          recording ? (
            <CompactVoiceWaveform audioLevels={voice.audioLevels} />
          ) : finishing || phase === "preparing" ? (
            <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
          ) : undefined
        }
      />
    </RowPressable>
  );
}

function useDiscardOnLeave({ discard }: Voice) {
  const focused = useIsFocused();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a test must not keep the microphone once its page closes or another covers it
  useEffect(() => (focused ? discard : undefined), [focused, discard]);
}

/** Says back what the environment's model hears, without cleanup. */
export function TestModelRow(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const status = AsyncResult.getOrElse(
    useAtomValue(voiceSpeechStatusAtom(props.environmentId)),
    () => null,
  );
  const [transcript, setTranscript] = useState<string | null>(null);
  const label = gt`Test model`;
  const voice = useVoiceInputController({
    ownerKey: `voice-model-test:${props.environmentId}`,
    label,
    context: undefined,
    selection: NOTHING,
    readDraftMessage: () => "",
    onChangeDraftMessage: setTranscript,
    onChangeSelection: () => {},
  });
  useDiscardOnLeave(voice);
  if (!status?.supported || status.state === "missing-model") return null;
  return (
    <>
      <VoiceTestRow
        voice={voice}
        label={label}
        hint={gt`Say a sentence to see what it hears.`}
        recording={gt`Listening…`}
        finishing={gt`Transcribing…`}
        onStart={() => {
          setTranscript(null);
          voice.start();
        }}
      />
      {transcript === null ? null : (
        <View className="px-4 pb-4">
          <Text
            accessibilityLiveRegion="polite"
            selectable
            textRole="body"
            className="text-foreground"
          >
            {transcript}
          </Text>
        </View>
      )}
    </>
  );
}

/** Records up to ten seconds and plays them back. The audio stays on this phone. */
export function TestMicrophoneRow() {
  const gt = useGT();
  const label = gt`Test microphone`;
  const voice = useVoiceInputController({
    ownerKey: "microphone-test",
    label,
    context: undefined,
    microphoneTest: true,
    selection: NOTHING,
    readDraftMessage: () => "",
    onChangeDraftMessage: () => {},
    onChangeSelection: () => {},
    recordingHandler: (uri, { signal }) =>
      playRecording(uri, signal).catch(() => {
        throw new VoiceTranscriptionError({
          code: "transcription-failed",
          ...translatableMessage(msg("Could not play this recording. Try recording again.")),
        });
      }),
  });
  useDiscardOnLeave(voice);
  const { stop } = voice;
  const full = voice.state.phase === "recording" && voice.elapsedSeconds >= TEST_SECONDS;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the recorder reports its time, and the test ends at ten seconds
  useEffect(() => {
    if (full) stop();
  }, [full, stop]);
  return (
    <VoiceTestRow
      voice={voice}
      label={label}
      hint={gt`Record ten seconds and play them back.`}
      recording={gt`Recording…`}
      finishing={gt`Playing…`}
      onStart={voice.start}
    />
  );
}

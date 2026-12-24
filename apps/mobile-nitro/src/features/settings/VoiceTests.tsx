import { useAtomValue } from "@effect/atom-react";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { voiceStatusAtom } from "../../state/voice.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  globalVoiceSession,
  playRecording,
  useGlobalVoiceInput,
  type VoiceInputTarget,
} from "../voice/voiceSession.ts";
import { TextBlock } from "./controls.tsx";

const NOTHING = { start: 0, end: 0 };
const TEST_SECONDS = 10;
const LEVEL_BARS = 8;

function LevelBars(props: { readonly levels: ReadonlyArray<number> }) {
  const theme = useTheme();
  return (
    <View layout={{ height: 20, flexDirection: "row", alignItems: "center", gap: 2 }}>
      {props.levels.slice(-LEVEL_BARS).map((level, index) => (
        <View
          // Bars are positional: index is the slot, its height the level shifting through it.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          layout={{ width: 3, height: 3 + level * 17 }}
          style={{ background: theme.secondary, cornerRadius: 1.5 }}
        />
      ))}
    </View>
  );
}

/** One row that records, and says what it is doing. Tapping it again ends that. */
function VoiceTestRow(props: {
  readonly target: Omit<VoiceInputTarget, "readDraft" | "context">;
  readonly hint: string;
  readonly recording: string;
  readonly finishing: string;
  readonly seconds?: number;
  readonly disabled?: boolean;
  readonly onStart?: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const focused = useIsFocused();
  const voice = useGlobalVoiceInput();
  const { target, seconds } = props;
  const { ownerKey } = target;
  const isOwner = voice.ownerKey === ownerKey;
  const phase = isOwner ? voice.state.phase : "idle";
  const recording = phase === "recording";
  const finishing = phase === "transcribing" || phase === "post-processing";
  const available =
    isOwner && voice.isBusy
      ? true
      : (target.microphoneTest === true || voice.isAvailable) && !voice.isBusy;

  // While its row is on screen, the test needs no floating dictation pill.
  useEffect(() => {
    if (!focused) return;
    globalVoiceSession.setOwnerFocused(ownerKey, true);
    return () => {
      globalVoiceSession.setOwnerFocused(ownerKey, false);
      // A test must not keep the microphone once its page closes or another covers it.
      globalVoiceSession.cancel(ownerKey);
    };
  }, [focused, ownerKey]);
  const full = recording && seconds !== undefined && voice.elapsedSeconds >= seconds;
  useEffect(() => {
    if (full) globalVoiceSession.stop();
  }, [full]);

  const error = phase === "error" ? voice.state.error : null;
  return (
    <GroupedRow
      icon={recording ? "stop.fill" : "mic"}
      title={
        recording
          ? props.recording
          : finishing
            ? props.finishing
            : phase === "preparing"
              ? m(msg("Opening microphone…"))
              : target.label
      }
      subtitle={error ?? (recording ? m(msg("Tap to stop")) : props.hint)}
      subtitleLines={1}
      disabled={!available || props.disabled === true}
      accessory={
        recording ? (
          <LevelBars levels={voice.levels} />
        ) : finishing || phase === "preparing" ? (
          <ActivityIndicator />
        ) : error === null ? undefined : (
          <Text fontSize={15} color={theme.danger}>
            {m(msg("Failed"))}
          </Text>
        )
      }
      onPress={() => {
        if (recording) globalVoiceSession.stop();
        else if (finishing || phase === "preparing") globalVoiceSession.cancel(ownerKey);
        else {
          props.onStart?.();
          void globalVoiceSession.start({
            ...target,
            readDraft: () => ({ ownerKey, text: "", selection: NOTHING }),
            context: null,
          });
        }
      }}
    />
  );
}

/** Says back what the environment's model hears, without cleanup. */
export function TestModelRow(props: {
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const status = AsyncResult.getOrElse(
    useAtomValue(voiceStatusAtom(props.environmentId)),
    () => null,
  );
  const [transcript, setTranscript] = useState<string | null>(null);
  if (!status?.supported || status.state === "missing-model") return null;
  return (
    <>
      <VoiceTestRow
        target={{
          ownerKey: `voice-model-test:${props.environmentId}`,
          label: m(msg("Test model")),
          commitDraft: setTranscript,
          recordingHandler: null,
        }}
        hint={m(msg("Say a sentence to see what it hears."))}
        recording={m(msg("Listening…"))}
        finishing={m(msg("Transcribing…"))}
        disabled={props.disabled}
        onStart={() => setTranscript(null)}
      />
      {transcript === null ? null : <TextBlock lines={[transcript]} />}
    </>
  );
}

/** Records up to ten seconds and plays them back. The audio stays on this phone. */
export function TestMicrophoneRow(props: { readonly disabled: boolean }) {
  const m = useMessages();
  return (
    <VoiceTestRow
      target={{
        ownerKey: "microphone-test",
        label: m(msg("Test microphone")),
        commitDraft: () => {},
        microphoneTest: true,
        recordingHandler: (path, { signal }) =>
          playRecording(path, signal).catch(() => {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              ...translatableMessage(msg("Could not play this recording. Try recording again.")),
            });
          }),
      }}
      seconds={TEST_SECONDS}
      disabled={props.disabled}
      hint={m(msg("Record ten seconds and play them back."))}
      recording={m(msg("Recording…"))}
      finishing={m(msg("Playing…"))}
    />
  );
}

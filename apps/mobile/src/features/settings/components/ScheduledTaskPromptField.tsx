import { T, useGT, useMessages } from "gt-react-native";
import { TextInput, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import type { ComposerEditorSelection } from "../../../components/ComposerEditor";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
  VoiceWaveform,
} from "../../voice-input/ComposerDictationControl";
import type { useVoiceInputController } from "../../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../../voice-input/voiceInputPresentation";

const FIRST_LINE_HEIGHT = 24;

export function ScheduledTaskPromptField(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly selection: ComposerEditorSelection;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
  readonly disabled: boolean;
  readonly voiceInput: ReturnType<typeof useVoiceInputController>;
}) {
  const gt = useGT();
  const m = useMessages();
  const voice = props.voiceInput;
  const presentation = resolveVoiceComposerPresentation(voice.state, m);
  const phase = voice.state.phase;
  // The scope covers an empty prompt from the start of recording until the transcript lands. A
  // prompt that already had text stays readable, and its level floats above it instead.
  const dictationCoversDraft =
    !voice.draftHadText &&
    (phase === "recording" || phase === "transcribing" || phase === "post-processing");
  const dictationLevelFloats =
    voice.draftHadText && (phase === "recording" || phase === "transcribing");

  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-3">
      <Text className="text-sm text-foreground-muted">
        <T>Prompt</T>
      </Text>
      <View className="flex-row items-end">
        {dictationLevelFloats ? (
          <View pointerEvents="none" className="absolute inset-x-0 bottom-full z-10 pb-1">
            <ComposerDictationLevelPill
              audioLevels={voice.audioLevels}
              phase={voice.state.phase}
              captureConfirmed={voice.captureConfirmed}
              statusLabel={presentation.statusLabel}
            />
          </View>
        ) : null}
        <View className="min-w-0 flex-1">
          {/* Kept mounted at opacity 0 so the prompt keeps its height, caret, and focus. */}
          <TextInput
            accessibilityLabel={gt`Prompt`}
            accessibilityElementsHidden={dictationCoversDraft}
            importantForAccessibility={dictationCoversDraft ? "no-hide-descendants" : "auto"}
            value={props.value}
            onChangeText={props.onChange}
            selection={props.selection}
            onSelectionChange={({ nativeEvent }) => props.onChangeSelection(nativeEvent.selection)}
            readOnly={props.disabled || voice.freezesEditor}
            multiline
            scrollEnabled
            textAlignVertical="top"
            placeholder={gt`What should the agent do each time?`}
            placeholderTextColorClassName="accent-foreground-muted"
            className="max-h-40 min-h-24 min-w-0 font-sans text-base text-foreground"
            style={{ opacity: dictationCoversDraft ? 0 : 1 }}
          />
          {dictationCoversDraft ? (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="none"
              className="absolute inset-x-0 top-0 flex-row items-center"
              style={{ height: FIRST_LINE_HEIGHT }}
            >
              <VoiceWaveform audioLevels={voice.audioLevels} phase={voice.state.phase} />
            </View>
          ) : null}
        </View>
        <ComposerDictationButton
          state={voice.state}
          statusLabel={presentation.statusLabel}
          isAvailable={voice.isAvailable}
          disabled={props.disabled}
          onStart={voice.start}
          onStop={voice.stop}
          onCancel={voice.cancel}
        />
      </View>
      <ComposerDictationError
        error={phase === "error" ? voice.state.error : null}
        code={voice.state.errorCode}
        onDismiss={voice.cancel}
      />
    </View>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { offersModel } from "@t3tools/client-runtime/model-availability";
import {
  speechLanguageChoice,
  speechLanguageLabel,
} from "@t3tools/client-runtime/speech-model-search";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig as T3ServerConfig } from "@t3tools/contracts/server";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import { DEFAULT_SPEECH_POST_PROCESSING_PROMPT } from "@t3tools/contracts/speech";
import { createModelSelection } from "@t3tools/shared/model";
import { cloudSpeechLanguages } from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";

import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { useEnvironmentServerConfig } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { voiceSpeechStatusAtom } from "../voice-input/voiceDestination";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSpeechDictionary } from "./SettingsVoiceDictionaryRouteScreens";
import { useScopedServerSettings } from "./useScopedServerSettings";
import { useSpeechPreferences } from "./useSpeechPreferences";

type Destination = VoiceTranscriptionDestination | undefined;

function useLocalSpeechStatus(destination: Destination) {
  const status = AsyncResult.getOrElse(
    useAtomValue(
      voiceSpeechStatusAtom(destination?.kind === "environment" ? destination.environmentId : null),
    ),
    () => null,
  );
  return status?.supported && status.state !== "missing-model" ? status : null;
}

function LanguageRow({ destination }: { readonly destination: Destination }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const status = useLocalSpeechStatus(destination);
  const [{ speechLanguage: preference }, change] = useSpeechPreferences();
  const model = destination?.kind === "cloud" ? cloudSpeechLanguages : status;
  // This phone's own recognizer follows the languages set in its Settings.
  if (!model) return null;
  const { label, languages } = speechLanguageChoice({ model, preference, locale }, m);
  return (
    <SettingsSelectRow
      label={gt`Language`}
      value={label}
      actions={[
        {
          id: "auto",
          title: gt({ context: "automatic language detection" })`Auto`,
          state: preference === "auto" ? "on" : "off",
        },
        ...languages.map((code) => ({
          id: code,
          title: speechLanguageLabel(code, locale),
          state: preference === code ? ("on" as const) : ("off" as const),
        })),
      ]}
      onSelect={(speechLanguage) => void change({ speechLanguage })}
    />
  );
}

export function useWordCount(count: number) {
  const gt = useGT();
  return count === 0
    ? gt({ context: "no dictionary words" })`None`
    : gt`${plural({ count }, { one: part`${{ count }} word`, other: part`${{ count }} words` })}`;
}

/** What dictation writes, whichever machine transcribes. */
export function VoiceTextSection({ destination }: { readonly destination: Destination }) {
  const gt = useGT();
  const navigation = useNavigation();
  const [preferences, change] = useSpeechPreferences();
  const words = useWordCount(preferences.speechCustomWords.length);
  return (
    <SettingsSection
      footer={gt`Cleanup sends the transcript and nearby draft text to a model, never audio.`}
    >
      <LanguageRow destination={destination} />
      <ListRow
        label={gt`Your dictionary`}
        // This phone's own recognizer takes no words, so only cleanup can apply them.
        {...(destination || preferences.speechCleanup
          ? {}
          : { description: gt`Needs an environment or cleanup.` })}
        detail={words}
        onPress={() => navigation.navigate("SettingsVoiceDictionary", { shared: false })}
      />
      <SettingsSwitchRow
        label={gt`Clean up transcripts`}
        value={preferences.speechCleanup}
        onValueChange={(speechCleanup) => void change({ speechCleanup })}
      />
    </SettingsSection>
  );
}

/** How an environment or a cloud provider turns speech into text. */
export function VoiceRecognitionSection({ destination }: { readonly destination: Destination }) {
  const gt = useGT();
  const status = useLocalSpeechStatus(destination);
  const [preferences, change] = useSpeechPreferences();
  if (!destination) return null;
  const openai = destination.kind === "cloud" && destination.provider === "openai";
  return (
    <SettingsSection title={gt`Recognition`}>
      {status?.supportsTranslation ? (
        <SettingsSwitchRow
          label={gt`Translate to English`}
          value={preferences.speechTranslateToEnglish}
          onValueChange={(speechTranslateToEnglish) => void change({ speechTranslateToEnglish })}
        />
      ) : null}
      <SettingsSwitchRow
        label={gt`Silence filtering`}
        {...(openai ? { subtitle: gt`OpenAI handles silence itself.` } : {})}
        value={preferences.speechSilenceFiltering}
        disabled={openai}
        onValueChange={(speechSilenceFiltering) => void change({ speechSilenceFiltering })}
      />
      <SettingsSwitchRow
        label={gt`Remove filler words`}
        subtitle={gt`Drop “um” and “uh”.`}
        value={preferences.speechRemoveFillerWords}
        onValueChange={(speechRemoveFillerWords) => void change({ speechRemoveFillerWords })}
      />
    </SettingsSection>
  );
}

/** Text that saves shortly after typing stops, and when the page closes. */
function useDeferredText(saved: string, save: (text: string) => void) {
  const [draft, setDraft] = useState<string | null>(null);
  const latest = useRef({ draft, save });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the typed text for the delayed save
  useEffect(() => {
    latest.current = { draft, save };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for a pause in typing before writing to storage
  useEffect(() => {
    if (draft === null) return;
    const timer = setTimeout(() => latest.current.save(draft), 500);
    return () => clearTimeout(timer);
  }, [draft]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the page keeps what was typed
  useEffect(
    () => () => {
      const { draft: typed, save: keep } = latest.current;
      if (typed !== null) keep(typed);
    },
    [],
  );
  return [draft ?? saved, setDraft] as const;
}

function CleanupInstructionsRows() {
  const gt = useGT();
  const [{ speechPostProcessingPrompt: prompt }, change] = useSpeechPreferences();
  const [text, setText] = useDeferredText(
    prompt.customInstructions,
    (customInstructions) =>
      void change((current) => ({
        speechPostProcessingPrompt: { ...current.speechPostProcessingPrompt, customInstructions },
      })),
  );
  return (
    <ListInputRow
      accessibilityLabel={gt`Custom cleanup instructions`}
      value={text}
      multiline
      onChangeText={(next) => setText(next.slice(0, 10_000))}
    />
  );
}

/** The cleanup model as the environments in scope have it; null values are mixed. */
function useCleanupModel() {
  const scoped = useScopedServerSettings();
  const selections = scoped.targets.map(
    ({ settings }) => settings.speechPostProcessingModelSelection,
  );
  const [first] = selections;
  return {
    ...scoped,
    separate: selections.every((selection) => (selection === null) === (first === null))
      ? first !== undefined && first !== null
      : null,
    selection: selections.every((selection) => JSON.stringify(selection) === JSON.stringify(first))
      ? (first ?? null)
      : null,
    locked: scoped.lockedReason("speechPostProcessingModelSelection"),
  };
}

const textModelOptions = (config: T3ServerConfig | null, selection: ModelSelection | null) => {
  const writers = new Set(
    config?.providers
      .filter((provider) => provider.supportsTextGeneration !== false)
      .map((provider) => provider.instanceId),
  );
  return buildModelOptions(config, selection, undefined, null).filter((option) =>
    writers.has(option.selection.instanceId),
  );
};

export function VoiceCleanupSection() {
  const gt = useGT();
  const navigation = useNavigation();
  const [preferences, change] = useSpeechPreferences();
  const { targets, separate, selection, locked, write } = useCleanupModel();
  const [cue, setCue] = useDeferredText(
    preferences.speechCorrectionWord,
    (text) => void change({ speechCorrectionWord: text.trim() }),
  );
  const [reference] = targets;
  const config = useEnvironmentServerConfig(reference?.environment.environmentId ?? null);
  if (!preferences.speechCleanup) return null;
  const { mode, customInstructions } = preferences.speechPostProcessingPrompt;
  const model = selection
    ? (textModelOptions(config, selection).find(
        (option) =>
          option.selection.instanceId === selection.instanceId &&
          option.selection.model === selection.model,
      )?.label ?? selection.model)
    : gt`Mixed`;
  return (
    <SettingsSection
      title={gt`Cleanup`}
      footer={locked ?? gt`Say the correction cue to fix a mistake, like “scratch that”.`}
    >
      <SettingsSelectRow
        label={gt`Instructions`}
        value={mode === "custom" ? gt`Custom` : gt`Built-in`}
        actions={[
          { id: "default", title: gt`Built-in`, state: mode === "default" ? "on" : "off" },
          { id: "custom", title: gt`Custom`, state: mode === "custom" ? "on" : "off" },
        ]}
        onSelect={(id) =>
          void change({
            speechPostProcessingPrompt:
              id === "custom"
                ? {
                    mode: "custom",
                    customInstructions: customInstructions.trim()
                      ? customInstructions
                      : DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
                  }
                : { mode: "default", customInstructions },
          })
        }
      />
      {mode === "custom" ? <CleanupInstructionsRows /> : null}
      {reference ? (
        <SettingsSwitchRow
          label={gt`Separate cleanup model`}
          {...(separate === null
            ? { subtitle: gt({ context: "values differ across targets" })`Mixed` }
            : {})}
          value={separate === true}
          disabled={locked !== undefined}
          onValueChange={(enabled) =>
            void write(({ textGenerationModelSelection: { instanceId, model, options } }) => ({
              speechPostProcessingModelSelection: enabled
                ? createModelSelection(instanceId, model, options)
                : null,
            }))
          }
        />
      ) : null}
      {reference && separate !== false ? (
        <ListRow
          label={gt({ context: "language model that cleans up transcripts" })`Model`}
          detail={model}
          disabled={locked !== undefined}
          onPress={() => navigation.navigate("SettingsVoiceCleanupModel")}
        />
      ) : null}
      <ListInputRow
        label={gt`Correction cue`}
        placeholder={gt({ context: "example voice correction cue" })`sorry`}
        value={cue}
        onChangeText={(next) => setCue(next.slice(0, 50))}
      />
    </SettingsSection>
  );
}

/** Words everyone who dictates in the selected scope shares. */
export function SharedDictionarySection() {
  const gt = useGT();
  const navigation = useNavigation();
  const { words, total, projectLabel } = useSpeechDictionary(true);
  const count = useWordCount(words.length);
  if (total === 0) return null;
  return (
    <SettingsSection>
      <ListRow
        label={projectLabel === null ? gt`Shared dictionary` : gt`Project dictionary`}
        detail={count}
        onPress={() => navigation.navigate("SettingsVoiceDictionary", { shared: true })}
      />
    </SettingsSection>
  );
}

export function SettingsVoiceCleanupModelRouteScreen() {
  const navigation = useNavigation();
  const { targets, selection: shared, write } = useCleanupModel();
  const [reference] = targets;
  const configs = useAtomValue(environmentServerConfigsAtom);
  if (!reference) return null;
  const config = configs.get(reference.environment.environmentId) ?? null;
  const selection = shared ?? reference.settings.speechPostProcessingModelSelection;
  // One model is saved to all of them, so only those they all have are offered.
  const options = textModelOptions(config, selection).filter((option) =>
    targets.every(({ environment }) =>
      offersModel(configs.get(environment.environmentId)?.providers, option.selection),
    ),
  );
  const save = (next: ModelSelection) =>
    void write(() => ({ speechPostProcessingModelSelection: next }));
  return (
    <ThreadSettingsPickerScreen
      environmentId={reference.environment.environmentId}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(options)}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={(option) => save(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) save({ ...selection, options });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}

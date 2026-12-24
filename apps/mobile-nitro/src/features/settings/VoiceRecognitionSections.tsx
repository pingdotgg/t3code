import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { offersModel } from "@t3tools/client-runtime/model-availability";
import {
  SPEECH_UNLOAD_LABELS,
  SPEECH_UNLOAD_TIMEOUTS,
  speechHardware,
} from "@t3tools/client-runtime/speech-engine";
import {
  speechLanguageChoice,
  speechLanguageLabel,
} from "@t3tools/client-runtime/speech-model-search";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type SpeechAcceleration,
  type SpeechModelUnloadTimeout,
} from "@t3tools/contracts/speech";
import { createModelSelection } from "@t3tools/shared/model";
import { cloudSpeechLanguages } from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { usePickedValues } from "../../lib/usePickedValues.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import {
  unloadVoiceModel,
  updateVoiceEngine,
  type VoiceEnginePatch,
  voiceConnectionAtom,
  voiceModelsAtom,
  voiceStatusAtom,
} from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { alert } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import { ActionRow, FieldRow, ToggleRow, ValueRow } from "./controls.tsx";
import { useScopedServerSettings } from "./useScopedServerSettings.ts";
import { useSpeechPreferences } from "./useSpeechPreferences.ts";
import { useSpeechDictionary } from "./VoiceDictionaryScreens.tsx";

type Destination = VoiceTranscriptionDestination | null;

/** The device's language, which a recommended model must transcribe. */
export const deviceSpeechLanguage = () =>
  new Intl.DateTimeFormat().resolvedOptions().locale.split("-")[0]!.toLowerCase();

/** A row whose value is picked from a native menu. */
export function MenuRow(props: {
  readonly label: string;
  readonly value: string;
  readonly choices: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly selected: string;
  readonly disabled?: boolean;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <ValueRow
      label={props.label}
      value={props.value}
      chevron="down"
      disabled={props.disabled === true}
      menu={
        <MenuOverlay
          accessibilityTitle={`${props.label}, ${props.value}`}
          items={props.choices.map((choice) => ({
            ...choice,
            group: "choices",
            on: choice.id === props.selected,
          }))}
          onSelect={props.onSelect}
        />
      }
    />
  );
}

function useLocalSpeechStatus(destination: Destination) {
  const status = AsyncResult.getOrElse(
    useAtomValue(
      voiceStatusAtom(destination?.kind === "environment" ? destination.environmentId : null),
    ),
    () => null,
  );
  return status?.supported && status.state !== "missing-model" ? status : null;
}

function LanguageRow(props: { readonly destination: Destination }) {
  const { destination } = props;
  const m = useMessages();
  const locale = useLocale();
  const status = useLocalSpeechStatus(destination);
  const [{ speechLanguage: preference }, change] = useSpeechPreferences();
  const model = destination?.kind === "cloud" ? cloudSpeechLanguages : status;
  // This phone's own recognizer follows the languages set in its Settings.
  if (!model) return null;
  const { label, languages } = speechLanguageChoice({ model, preference, locale }, m);
  return (
    <MenuRow
      label={m(msg("Language"))}
      value={label}
      selected={preference}
      choices={[
        { id: "auto", title: m(msg({ context: "automatic language detection" })`Auto`) },
        ...languages.map((code) => ({ id: code, title: speechLanguageLabel(code, locale) })),
      ]}
      onSelect={(speechLanguage) => void change({ speechLanguage })}
    />
  );
}

function useWordCount(count: number): string {
  const m = useMessages();
  return count === 0
    ? m(msg({ context: "no dictionary words" })`None`)
    : m(
        msg`${plural(
          { count },
          { one: part`${{ count }} word`, other: part`${{ count }} words` },
        )}`,
      );
}

/** What dictation writes, whichever machine transcribes. */
export function VoiceTextSection(props: { readonly destination: Destination }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const [preferences, change] = useSpeechPreferences();
  const words = useWordCount(preferences.speechCustomWords.length);
  return (
    <GroupedSection
      footer={m(msg("Cleanup sends the transcript and nearby draft text to a model, never audio."))}
    >
      <LanguageRow destination={props.destination} />
      <GroupedRow
        title={m(msg("Your dictionary"))}
        // This phone's own recognizer takes no words, so only cleanup can apply them.
        {...(props.destination !== null || preferences.speechCleanup
          ? {}
          : { subtitle: m(msg("Needs an environment or cleanup.")) })}
        detail={words}
        chevron
        onPress={() => navigation.push("VoiceDictionary", { shared: false })}
      />
      <ToggleRow
        title={m(msg("Clean up transcripts"))}
        value={preferences.speechCleanup}
        onChange={(speechCleanup) => void change({ speechCleanup })}
      />
    </GroupedSection>
  );
}

/** How an environment or a cloud provider turns speech into text. */
export function VoiceRecognitionSection(props: {
  readonly destination: VoiceTranscriptionDestination;
}) {
  const { destination } = props;
  const m = useMessages();
  const status = useLocalSpeechStatus(destination);
  const [preferences, change] = useSpeechPreferences();
  const openai = destination.kind === "cloud" && destination.provider === "openai";
  return (
    <GroupedSection title={m(msg("Recognition"))}>
      {status?.supportsTranslation ? (
        <ToggleRow
          title={m(msg("Translate to English"))}
          value={preferences.speechTranslateToEnglish}
          onChange={(speechTranslateToEnglish) => void change({ speechTranslateToEnglish })}
        />
      ) : null}
      <ToggleRow
        title={m(msg("Silence filtering"))}
        {...(openai ? { description: m(msg("OpenAI handles silence itself.")) } : {})}
        value={preferences.speechSilenceFiltering}
        disabled={openai}
        onChange={(speechSilenceFiltering) => void change({ speechSilenceFiltering })}
      />
      <ToggleRow
        title={m(msg("Remove filler words"))}
        description={m(msg("Drop “um” and “uh”."))}
        value={preferences.speechRemoveFillerWords}
        onChange={(speechRemoveFillerWords) => void change({ speechRemoveFillerWords })}
      />
    </GroupedSection>
  );
}

/** What the environment transcribes on, and how long its model stays in memory. */
export function SpeechEngineSection(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const focused = useIsFocused();
  const connection = useAtomValue(voiceConnectionAtom(props.environmentId));
  const statusAtom = voiceStatusAtom(props.environmentId);
  const statusResult = useAtomValue(statusAtom);
  const status = AsyncResult.getOrElse(statusResult, () => null);
  const refreshStatus = useAtomRefresh(statusAtom);
  const models =
    AsyncResult.getOrElse(useAtomValue(voiceModelsAtom(props.environmentId)), () => null)?.models ??
    [];
  const canManage = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  // A save doesn't grey the rows: they show the pick at once.
  const { shown: engine, pick } = usePickedValues(status?.supported ? status : null);
  const [saves, setSaves] = useState(0);
  const [unloading, setUnloading] = useState(false);
  const disabled =
    !canManage ||
    models.some((model) => model.state === "downloading" || model.state === "verifying");
  const loadState = status?.supported ? status.modelLoadState : undefined;

  // The environment changes model memory on its own (idle unload, dictation), so poll while
  // shown, one request at a time: refreshing cancels a pending one.
  useEffect(() => {
    if (loadState === undefined || disabled || saves > 0 || !focused || statusResult.waiting)
      return;
    const timer = setTimeout(refreshStatus, 1_000);
    return () => clearTimeout(timer);
  }, [loadState, disabled, saves, focused, statusResult.waiting, refreshStatus]);

  if (connection === null || engine === null) return null;
  const hardware = speechHardware(engine, m);

  const run = async (change: VoiceEnginePatch | "unload", failure: string) => {
    setSaves((count) => count + 1);
    const result =
      change === "unload"
        ? await runAtomCommand(appAtomRegistry, unloadVoiceModel, connection)
        : await runAtomCommand(appAtomRegistry, updateVoiceEngine, {
            prepared: connection,
            ...change,
          });
    setSaves((count) => count - 1);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      alert(
        failure,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : String(cause),
      );
    }
    refreshStatus();
    return result._tag === "Success";
  };

  return (
    <GroupedSection
      title={m(msg("Performance"))}
      {...(loadState === undefined
        ? {}
        : {
            footer:
              loadState === "busy"
                ? m(msg("The speech engine is busy."))
                : loadState === "unloaded"
                  ? m(msg("No speech model is loaded."))
                  : m(msg("Loads again when you transcribe.")),
          })}
    >
      <MenuRow
        label={m(msg("Hardware"))}
        value={hardware.label}
        selected={engine.acceleration}
        disabled={disabled}
        choices={hardware.choices.map(({ value, label }) => ({ id: value, title: label }))}
        onSelect={(id) => {
          const acceleration = id as SpeechAcceleration;
          void pick({ acceleration }, () =>
            run({ acceleration }, m(msg("Could not change transcription hardware"))),
          );
        }}
      />
      <MenuRow
        label={m(msg("Unload model"))}
        value={m(SPEECH_UNLOAD_LABELS[engine.modelUnloadTimeout])}
        selected={engine.modelUnloadTimeout}
        disabled={disabled}
        choices={SPEECH_UNLOAD_TIMEOUTS.map((timeout) => ({
          id: timeout,
          title: m(SPEECH_UNLOAD_LABELS[timeout]),
        }))}
        onSelect={(id) => {
          const modelUnloadTimeout = id as SpeechModelUnloadTimeout;
          void pick({ modelUnloadTimeout }, () =>
            run({ modelUnloadTimeout }, m(msg("Could not change when the model unloads"))),
          );
        }}
      />
      {loadState === undefined ? null : (
        <ActionRow
          title={m(msg("Unload now"))}
          busy={unloading}
          disabled={disabled || loadState !== "loaded"}
          onPress={() => {
            setUnloading(true);
            void run("unload", m(msg("Could not unload the model"))).finally(() =>
              setUnloading(false),
            );
          }}
        />
      )}
    </GroupedSection>
  );
}

/** Saves text shortly after typing stops, and when the page closes. */
function useDeferredSave(save: (text: string) => void): (text: string) => void {
  const latest = useRef(save);
  const pending = useRef<{ readonly text: string; readonly timer: ReturnType<typeof setTimeout> }>(
    undefined,
  );
  useLayoutEffect(() => {
    latest.current = save;
  });
  const flush = useRef(() => {
    const waiting = pending.current;
    if (waiting === undefined) return;
    clearTimeout(waiting.timer);
    pending.current = undefined;
    latest.current(waiting.text);
  });
  useEffect(() => {
    const { current } = flush;
    return current;
  }, []);
  return (text) => {
    if (pending.current !== undefined) clearTimeout(pending.current.timer);
    pending.current = { text, timer: setTimeout(() => flush.current(), 500) };
  };
}

function CleanupInstructionsRow() {
  const [{ speechPostProcessingPrompt }, change] = useSpeechPreferences();
  const save = useDeferredSave(
    (text) =>
      void change((current) => ({
        speechPostProcessingPrompt: {
          ...current.speechPostProcessingPrompt,
          customInstructions: text.slice(0, 10_000),
        },
      })),
  );
  return (
    <FieldRow
      defaultValue={speechPostProcessingPrompt.customInstructions}
      multiline
      onChange={save}
    />
  );
}

/** Shown while cleanup is on. */
export function VoiceCleanupSection() {
  const m = useMessages();
  const [preferences, change] = useSpeechPreferences();
  const { targets, lockedReason, write } = useScopedServerSettings();
  const saveCue = useDeferredSave(
    (text) => void change({ speechCorrectionWord: text.trim().slice(0, 50) }),
  );
  const selections = targets.map(({ settings }) => settings.speechPostProcessingModelSelection);
  const [first = null] = selections;
  const [reference] = targets;
  const environmentId = reference?.environment.environmentId ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));

  const mixed = m(msg("Mixed"));
  const uniform = selections.every((entry) => JSON.stringify(entry) === JSON.stringify(first));
  const separate = selections.every((entry) => (entry === null) === (first === null))
    ? first !== null
    : null;
  const locked = lockedReason("speechPostProcessingModelSelection");
  const { mode, customInstructions } = preferences.speechPostProcessingPrompt;
  const model =
    uniform && first !== null
      ? (findModelOption(config, buildModelOptions(config, first, null), first)?.label ??
        first.model)
      : mixed;
  return (
    <GroupedSection
      title={m(msg("Cleanup"))}
      footer={locked ?? m(msg("Say the correction cue to fix a mistake, like “scratch that”."))}
    >
      <MenuRow
        label={m(msg("Instructions"))}
        value={mode === "custom" ? m(msg("Custom")) : m(msg("Built-in"))}
        selected={mode}
        choices={[
          { id: "default", title: m(msg("Built-in")) },
          { id: "custom", title: m(msg("Custom")) },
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
      {mode === "custom" ? <CleanupInstructionsRow /> : null}
      {reference === undefined ? null : (
        <ToggleRow
          title={m(msg("Separate cleanup model"))}
          {...(separate === null ? { description: mixed } : {})}
          value={separate === true}
          disabled={locked !== undefined}
          onChange={(enabled) =>
            void write(({ textGenerationModelSelection: { instanceId, model, options } }) => ({
              speechPostProcessingModelSelection: enabled
                ? createModelSelection(instanceId, model, options)
                : null,
            }))
          }
        />
      )}
      {environmentId === null || separate === false ? null : (
        <ValueRow
          label={m(msg({ context: "language model that cleans up transcripts" })`Model`)}
          value={model}
          chevron="right"
          disabled={locked !== undefined}
          onPress={() =>
            openModelPickerForDraft({
              environmentId,
              projectId: null,
              selection: first,
              runtimeMode: null,
              // One model is saved to all of them, so only those they all have are offered.
              accepts: (selection) =>
                config?.providers.find((provider) => provider.instanceId === selection.instanceId)
                  ?.supportsTextGeneration !== false &&
                targets.every(({ environment }) =>
                  offersModel(
                    appAtomRegistry.get(
                      serverEnvironment.configValueAtom(environment.environmentId),
                    )?.providers,
                    selection,
                  ),
                ),
              onSelectModel: (selection) =>
                void write(() => ({ speechPostProcessingModelSelection: selection })),
            })
          }
        />
      )}
      <FieldRow
        label={m(msg("Correction cue"))}
        placeholder={m(msg({ context: "example voice correction cue" })`sorry`)}
        defaultValue={preferences.speechCorrectionWord}
        onChange={saveCue}
      />
    </GroupedSection>
  );
}

/** Words everyone who dictates in the selected scope shares. */
export function SharedDictionarySection() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { words, projectLabel } = useSpeechDictionary(true);
  const count = useWordCount(words.length);
  return (
    <GroupedSection>
      <ValueRow
        label={projectLabel === null ? m(msg("Shared dictionary")) : m(msg("Project dictionary"))}
        value={count}
        chevron="right"
        onPress={() => navigation.push("VoiceDictionary", { shared: true })}
      />
    </GroupedSection>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { ReadAloudSettingsSection } from "./ReadAloudSettingsSection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  installEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  linkEnvironmentSpeechModels,
  removeEnvironmentSpeechModel,
  selectEnvironmentSpeechModel,
  speechModelDownloadErrorDetail,
  unloadEnvironmentSpeechModel,
  updateEnvironmentSpeechAcceleration,
  updateEnvironmentSpeechModelUnloadTimeout,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  CLOUD_SPEECH_LABELS,
  CloudSpeechProvider,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type EnvironmentId,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
  type ProjectId,
  type SpeechAcceleration,
  type SpeechBenchmarkTier,
  type SpeechCustomWords,
  type SpeechModelUnloadTimeout,
  type VoiceShortcutMode,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { resolveSpeechPostProcessingModelSelection } from "@t3tools/shared/serverSettings";
import {
  cloudSpeechLanguagesFor,
  chooseSetupSpeechModel,
  recommendSpeechModels,
  speechModelDownloadPercent,
  type SpeechRecommendationRole,
} from "@t3tools/shared/speech";
import {
  AudioLinesIcon,
  CheckIcon,
  DownloadIcon,
  LanguagesIcon,
  KeyRoundIcon,
  LaptopIcon,
  MonitorIcon,
  MicOffIcon,
  MicIcon,
  PlusIcon,
  RefreshCwIcon,
  StarIcon,
  Trash2Icon,
  UnplugIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { msg, T, useGT, useLocale, useMessages, Var, plural, part, type Msg } from "gt-react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { supportsAppleSpeechLocale, useAppleSpeechLocales } from "../../speech/appleSpeech";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import {
  listAudioInputs,
  updateMicrophoneOrder,
  type BrowserMicrophone,
} from "../../speech/browserMicrophones";
import {
  microphoneOrder,
  preferredMicrophoneId,
  rememberMicrophones,
} from "../../speech/microphoneOrder";
import { preferredSpeechLanguages } from "../../speech/preferredSpeechLanguages";
import {
  chooseAudioDestination,
  chooseTranscriptCleanup,
  useCleanupGrant,
  useRawAudioChoice,
} from "../../speech/voiceConsent";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import { useTextGenerationTargets } from "../../textGenerators";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { isClientHostEnvironment } from "../../state/clientHostEnvironment";
import { hostEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentPresentations } from "../../state/presentation";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import {
  useEnvironmentSpeechInput,
  APPLE_SPEECH_LABEL,
  useVoiceTranscriptionDestination,
} from "../../speech/useEnvironmentSpeechInput";
import { ComposerSpeechControls } from "../chat/ComposerSpeechButton";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { SpeechProviderIcon as CloudSpeechLogo } from "./SpeechProviderIcon";
import { TraitsPicker } from "../chat/TraitsPicker";
import { VoiceInputSetup } from "../chat/VoiceInputSetup";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { Input } from "../ui/input";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { MicrophoneOrderList } from "./MicrophoneOrderList";
import { MicrophoneTest } from "./MicrophoneTest";
import { CloudVoiceConfiguration, OpenRouterDictationModel } from "./CloudVoiceConfiguration";
import {
  ModelBenchmarks,
  orderSpeechLanguages,
  useSpeechModelSizeFormatter,
} from "./SpeechModelComparison";
import { SpeechLanguageSelect } from "./SpeechLanguageSelect";
import { filterSpeechModels, type SpeechModelSort } from "./speechModelBrowser";
import { AdvancedSettings, useAdvancedSettingsOpen } from "./AdvancedSettings";
import { ModelCatalogToolbar } from "./ModelCatalogToolbar";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsInertControl,
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const OFF = "off";
const UNSET = "unset";
const DEVICE = "device";
const SHORTCUT_MODES: Record<VoiceShortcutMode, { label: string | Msg; hint: string }> = {
  auto: {
    label: msg({ context: "dictation shortcut mode" })`Auto`,
    hint: msg("Tap to toggle, hold to talk"),
  },
  hold: {
    label: msg({ context: "dictation shortcut mode: record while the key is held" })`Hold`,
    hint: msg("Record while held"),
  },
  toggle: {
    label: msg({ context: "dictation shortcut mode: tap to start and stop" })`Toggle`,
    hint: msg("Tap to start, tap to stop"),
  },
};
const UNLOAD_LABELS: Record<SpeechModelUnloadTimeout, string | Msg> = {
  never: msg({ context: "unload the speech model" })`Never`,
  immediately: msg("Immediately"),
  min_2: msg("After 2 minutes"),
  min_5: msg("After 5 minutes"),
  min_10: msg("After 10 minutes"),
  min_15: msg("After 15 minutes"),
  hour_1: msg("After 1 hour"),
};
const normalizeTerm = (value: string) => value.replace(/\s+/g, " ").trim().normalize("NFC");
const spellingsOf = (words: SpeechCustomWords) =>
  new Set(
    words.flatMap(({ term, aliases }) =>
      [term, ...aliases].map((spelling) => spelling.toLocaleLowerCase()),
    ),
  );

type ModelCardProps = {
  readonly model: EnvironmentSpeechModel;
  readonly comparisonLanguages: readonly string[];
  readonly recommendation: SpeechRecommendationRole | undefined;
  readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  readonly busy: boolean;
  readonly canCancel: boolean;
  readonly onDownload: () => void;
  readonly onSelect: () => void;
  readonly onCancel: () => void;
  readonly onDelete: () => void;
  readonly testControls?: ReactNode;
  /** Keeps the controls under the text, so a live test never squeezes the model's details. */
  readonly stacked?: boolean;
  readonly children?: ReactNode;
};

function ModelBadge(props: { icon: ReactNode; label: string; tooltip: string }) {
  return (
    <SharedTooltipTrigger render={<Badge variant="outline" />} label={props.tooltip}>
      {props.icon}
      {props.label}
    </SharedTooltipTrigger>
  );
}

function ModelCard(props: ModelCardProps) {
  const formatSize = useSpeechModelSizeFormatter();
  const gt = useGT();
  const locale = useLocale();
  const { model } = props;
  const downloading = model.state === "downloading" || model.state === "verifying";
  const removeLabel = model.linkedFrom
    ? gt`Stop using your ${{ name: model.name }} file; the file stays on disk`
    : gt`Delete ${{ name: model.name }}`;
  const percent = speechModelDownloadPercent(model.downloaded ?? 0, model.size);
  return (
    <div className="@container/model px-3 py-3">
      <div
        className={cn(
          "flex flex-col gap-2.5",
          !props.stacked &&
            "@min-[28rem]/model:flex-row @min-[28rem]/model:items-start @min-[28rem]/model:gap-4",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium leading-5">{model.name}</span>
            {props.recommendation ? (
              <ModelBadge
                icon={<StarIcon className="mr-1 size-3" />}
                label={
                  props.recommendation === "recommended"
                    ? gt`Recommended`
                    : props.recommendation === "faster"
                      ? gt({ context: "speech model badge, quicker than Recommended" })`Faster`
                      : gt`More accurate`
                }
                tooltip={
                  props.recommendation === "recommended"
                    ? gt`Balanced accuracy and speed for your selected languages on Handy’s reference benchmarks.`
                    : props.recommendation === "faster"
                      ? gt`Quicker than Recommended on this reference tier, with useful accuracy.`
                      : gt`Higher accuracy with a longer reference processing budget for your selected languages.`
                }
              />
            ) : null}
            {model.supportsStreaming ? (
              <ModelBadge
                icon={<AudioLinesIcon className="mr-1 size-3" />}
                label={gt({ context: "speech model capability" })`Streaming`}
                tooltip={gt`This model can transcribe speech while you record.`}
              />
            ) : null}
            {model.supportsTranslation ? (
              <ModelBadge
                icon={<LanguagesIcon className="mr-1 size-3" />}
                label={gt`Translate`}
                tooltip={gt`Can write English text from speech in another language. Turn on Translate to English to use it.`}
              />
            ) : null}
          </div>
          {model.description ? (
            <p className="mt-0.5 text-xs leading-normal text-muted-foreground">
              {model.description}
            </p>
          ) : null}
          {model.linkedFrom ? (
            <p className="mt-0.5 break-all text-2xs text-muted-foreground">
              <T>
                Using your file at <Var>{model.linkedFrom}</Var>
              </T>
            </p>
          ) : null}
          <ModelBenchmarks
            model={model}
            languages={props.comparisonLanguages}
            tier={props.benchmarkTier}
            facts={[
              ...(model.languages.length > 1
                ? [
                    gt`${plural(
                      { count: model.languages.length },
                      {
                        one: part`${{ count: model.languages.length }} language`,
                        other: part`${{ count: model.languages.length }} languages`,
                      },
                    )}`,
                  ]
                : model.benchmark
                  ? []
                  : [speechLanguageLabel(model.languages[0] ?? "", locale)]),
              formatSize(model.size),
            ]}
          />
          {downloading ? (
            <div className="mt-2">
              <div
                role="progressbar"
                aria-label={gt`${{ name: model.name }} download progress`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-1 overflow-hidden rounded-full bg-muted forced-colors:border"
              >
                <div
                  className="h-full bg-primary transition-[width] duration-200 forced-colors:bg-[Highlight]"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <p className="mt-1 text-2xs text-muted-foreground">
                {model.state === "verifying"
                  ? gt`Verifying download…`
                  : gt`${{ percent }}% downloaded`}
              </p>
            </div>
          ) : null}
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
          {props.testControls}
          {downloading ? (
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={gt`Cancel ${{ name: model.name }} download`}
              disabled={!props.canCancel}
              onClick={props.onCancel}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : model.state === "downloadable" ? (
            <Button size="sm" variant="outline" disabled={props.busy} onClick={props.onDownload}>
              <DownloadIcon />
              <T>Download</T>
            </Button>
          ) : model.active ? (
            <Button size="sm" variant="secondary" disabled>
              <CheckIcon />
              <T>Selected</T>
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={props.busy} onClick={props.onSelect}>
              <T>Use model</T>
            </Button>
          )}
          {model.state === "installed" ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="outline"
                  disabled={props.busy}
                  aria-label={removeLabel}
                  onClick={props.onDelete}
                />
              }
              label={removeLabel}
            >
              {model.linkedFrom ? <UnplugIcon /> : <Trash2Icon />}
            </SharedTooltipTrigger>
          ) : null}
        </div>
      </div>
      {props.children}
    </div>
  );
}

function DictionaryEditor(props: {
  readonly label: string;
  readonly words: SpeechCustomWords;
  readonly disabled?: boolean;
  readonly onChange: (words: SpeechCustomWords) => void;
}) {
  const gt = useGT();
  const { words, label, disabled = false, onChange } = props;
  const [termDraft, setTermDraft] = useState("");
  const termInputRef = useRef<HTMLTextAreaElement>(null);
  const [aliasDraft, setAliasDraft] = useState<{ term: string; value: string } | null>(null);
  const spellings = spellingsOf(words);
  const seen = new Set(spellings);
  const newTerms = termDraft
    .split(/[,\n]/)
    .map(normalizeTerm)
    .filter((term) => {
      const key = term.toLocaleLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const canAddTerm =
    !disabled &&
    newTerms.length > 0 &&
    newTerms.every((term) => term.length <= 50) &&
    words.length + newTerms.length <= 100;
  const addTerm = () => {
    if (!canAddTerm) return;
    onChange([...words, ...newTerms.map((term) => ({ term, aliases: [] }))]);
    setTermDraft("");
    termInputRef.current?.focus();
  };
  const addAlias = () => {
    if (!aliasDraft) return;
    const value = normalizeTerm(aliasDraft.value);
    if (!value || value.length > 50 || spellings.has(value.toLocaleLowerCase())) return;
    onChange(
      words.map((entry) =>
        entry.term === aliasDraft.term && entry.aliases.length < 8
          ? { term: entry.term, aliases: [...entry.aliases, value] }
          : entry,
      ),
    );
    setAliasDraft(null);
  };
  return (
    <>
      <div className="flex items-start gap-2">
        {/* One line while empty, so a wrapped placeholder never makes the field taller than Add. */}
        <div className="min-w-0 flex-1 [&_textarea]:placeholder-shown:whitespace-nowrap">
          <Textarea
            ref={termInputRef}
            value={termDraft}
            rows={1}
            maxLength={5_100}
            disabled={disabled}
            placeholder={gt`Add words, separated by commas`}
            aria-label={gt`Add a word or phrase to the ${{ label }}`}
            onChange={(event) => setTermDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              addTerm();
            }}
          />
        </div>
        <Button type="button" variant="outline" disabled={!canAddTerm} onClick={addTerm}>
          <PlusIcon />
          <T>Add</T>
        </Button>
      </div>
      {words.length > 0 ? (
        <ul
          aria-label={gt`${{ label }} entries`}
          className="mt-2.5 flex flex-col gap-1.5 @min-[32rem]/settings-row:flex-row @min-[32rem]/settings-row:flex-wrap"
        >
          {words.map(({ term, aliases }) => (
            <li
              key={term}
              className="flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 py-0.5 pl-2 pr-0.5 text-xs"
            >
              <bdi dir={textDirection(term)} className="font-medium">
                {term}
              </bdi>
              {aliases.length > 0 ? (
                <span className="text-muted-foreground">
                  ←{" "}
                  {aliases.map((alias, index) => (
                    <Fragment key={alias}>
                      {index > 0 ? ", " : null}
                      <bdi dir={textDirection(alias)}>{alias}</bdi>
                    </Fragment>
                  ))}
                </span>
              ) : null}
              {aliasDraft?.term === term ? (
                <Input
                  autoFocus
                  value={aliasDraft.value}
                  maxLength={50}
                  aria-label={gt`Alias for ${{ term }}`}
                  placeholder={gt`Misspelling`}
                  className="ms-auto w-32"
                  onChange={(event) => setAliasDraft({ term, value: event.target.value })}
                  onBlur={() => setAliasDraft(null)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === "Escape") {
                      event.stopPropagation();
                      // Unmounting the focused input lets the dialog move focus to a control whose
                      // tooltip would swallow the next Esc; the surface keeps Esc closing Settings.
                      event.currentTarget.closest<HTMLElement>("[data-app-modal]")?.focus();
                      setAliasDraft(null);
                    }
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    addAlias();
                  }}
                />
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  className="ms-auto"
                  disabled={disabled || aliases.length >= 8}
                  aria-label={gt`Add an alias for ${{ term }}`}
                  onClick={() => setAliasDraft({ term, value: "" })}
                >
                  <T>Alias</T>
                </Button>
              )}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                disabled={disabled}
                aria-label={gt`Remove ${{ term }}`}
                onClick={() => onChange(words.filter((entry) => entry.term !== term))}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** Device-saved editor content, locked with the reason its row shows while a project is selected. */
function DeviceEditorLock({ children }: { children: ReactNode }) {
  const { reason } = useSettingsControlLock({ devicePreference: true });
  if (reason === undefined) return children;
  return (
    <SettingsInertControl reason={reason} className="block w-full">
      {children}
    </SettingsInertControl>
  );
}

/** Vocabulary stored on the environment with the project, read by everyone who dictates there. */
function ProjectDictionaryRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const scope = useOptionalSettingsScope();
  const words = useScopedSettings((settings) => settings.speechProjectCustomWords);
  const updateScopedSettings = useUpdateScopedSettings();
  if (scope === null) return null;
  const isProjectScope = scope.scope.kind === "project" || scope.scope.kind === "checkout";
  return (
    <SettingsRow
      serverScoped
      settingKeys={["speechProjectCustomWords"]}
      {...setting("speech-project-dictionary")}
      title={isProjectScope ? gt`Project dictionary` : gt`Shared dictionary`}
      description={
        isProjectScope
          ? gt`Used by everyone who dictates in ${{ label: scope.scope.label }}.`
          : gt`Used by everyone who dictates on this environment.`
      }
    >
      <div className="mt-3 pb-2">
        <DictionaryEditor
          label={isProjectScope ? gt`project dictionary` : gt`shared dictionary`}
          words={words}
          disabled={scope.connectedEnvironments.length === 0}
          onChange={(next) => updateScopedSettings({ speechProjectCustomWords: next })}
        />
      </div>
    </SettingsRow>
  );
}

/** Cleanup runs on the draft's environment, so its model is an environment setting there. */
function CleanupModelRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { environment, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const targets = useTextGenerationTargets({
    environmentId: environment?.environmentId ?? null,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [
      settings.speechPostProcessingModelSelection,
      settings.textGenerationModelSelection,
    ],
  });
  const textGenerationProviders = targets.providers;
  const instanceEntries = targets.entries;
  const hasProvider = instanceEntries.some((entry) => entry.enabled && entry.isAvailable);
  const dedicated = settings.speechPostProcessingModelSelection !== null;
  const selection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection: resolveSpeechPostProcessingModelSelection(
        settings,
        textGenerationProviders,
      ),
    },
    textGenerationProviders,
  );
  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    textGenerationProviders,
    selection.instanceId,
    selection.model,
  );
  const instanceEntry = instanceEntries.find((entry) => entry.instanceId === selection.instanceId);
  const modelDisabledReason = useScopedModelDisabledReason(settings, instanceEntries, true);
  const setModel = (next: ReturnType<typeof createModelSelection>) => {
    const reason = modelDisabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Cleanup model not saved`,
        description: reason,
      });
      return;
    }
    updateSettings({ speechPostProcessingModelSelection: next });
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={["speechPostProcessingModelSelection"]}
      {...setting("speech-post-processing-model")}
      title={gt`Cleanup model`}
      description={gt`Model for transcript cleanup, such as a cheaper or faster one. When disabled, use the text generation model configured for this environment.`}
      control={
        connectedEnvironments.length === 0 ? (
          <span className="text-sm text-muted-foreground">
            <T>Connect an environment first.</T>
          </span>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
            {dedicated && (!hasProvider || !instanceEntry) ? (
              <span className="text-sm text-muted-foreground">
                <T>No text generation providers available.</T>
              </span>
            ) : null}
            {dedicated && hasProvider && instanceEntry ? (
              <>
                <ProviderModelPicker
                  environmentId={environment?.environmentId ?? null}
                  activeInstanceId={selection.instanceId}
                  model={selection.model}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  getModelDisabledReason={modelDisabledReason}
                  onInstanceModelChange={(instanceId, model) =>
                    setModel(pickModelSelection(selection, instanceId, model))
                  }
                />
                <TraitsPicker
                  provider={instanceEntry.driverKind}
                  models={instanceEntry.models}
                  model={selection.model}
                  modelOptions={selection.options ?? []}
                  allowPromptInjectedEffort={false}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    setModel(createModelSelection(selection.instanceId, selection.model, options))
                  }
                />
              </>
            ) : null}
            <Switch
              checked={dedicated}
              disabled={!dedicated && !hasProvider}
              onCheckedChange={(checked) =>
                updateSettings({
                  speechPostProcessingModelSelection: checked
                    ? createModelSelection(
                        settings.textGenerationModelSelection.instanceId,
                        settings.textGenerationModelSelection.model,
                        settings.textGenerationModelSelection.options,
                      )
                    : null,
                })
              }
              aria-label={gt`Use a separate cleanup model`}
            />
          </div>
        )
      }
    />
  );
}

function useVoiceModels(prepared: PreparedConnection | null) {
  const m = useMessages();
  const gt = useGT();
  const canManage = useEnvironmentScope(prepared?.environmentId ?? null, AuthSettingsWriteScope);
  const [models, setModels] = useState<readonly EnvironmentSpeechModel[]>([]);
  const [status, setStatus] = useState<EnvironmentSpeechStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [requestedDownload, setRequestedDownload] = useState<string | null>(null);
  const [actionConnection, setActionConnection] = useState(prepared);
  if (actionConnection !== prepared) {
    setActionConnection(prepared);
    setBusy(false);
    setRequestedDownload(null);
    setModels([]);
    setStatus(null);
    setLoadFailed(false);
  }
  const epoch = useRef(0);
  const refreshRevision = useRef(0);
  const refresh = useStableCallback(
    async (connection: PreparedConnection, mode: "foreground" | "progress") => {
      const current = epoch.current;
      const revision = ++refreshRevision.current;
      try {
        const [nextStatus, nextModels] = await Promise.all([
          runEnvironmentSpeech(getEnvironmentSpeechStatus(connection)),
          runEnvironmentSpeech(getEnvironmentSpeechModels(connection, mode === "foreground")),
        ]);
        if (current !== epoch.current || revision !== refreshRevision.current) return;
        setStatus(nextStatus);
        setModels((previous) => {
          if (mode === "foreground") return nextModels.models;
          const benchmarks = new Map(previous.map((model) => [model.id, model.benchmark]));
          return nextModels.models.map((model) => {
            const benchmark = benchmarks.get(model.id);
            return benchmark ? { ...model, benchmark } : model;
          });
        });
      } catch (error) {
        if (mode === "progress") return;
        if (current !== epoch.current || revision !== refreshRevision.current) return;
        setLoadFailed(true);
        toastManager.add({
          type: "error",
          title: gt`Could not load transcription models`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : String(error),
        });
      }
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the environment's model catalog when its connection becomes available
  useEffect(() => {
    epoch.current += 1;
    if (prepared) void refresh(prepared, "foreground");
    return () => {
      epoch.current += 1;
    };
  }, [prepared, refresh]);
  const downloading =
    requestedDownload !== null ||
    models.some((model) => model.state === "downloading" || model.state === "verifying");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls progress while a local request or the environment reports an active download
  useEffect(() => {
    if (!prepared || !downloading) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      await refresh(prepared, "progress");
      if (!cancelled) timer = window.setTimeout(() => void poll(), 1_000);
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [downloading, prepared, refresh]);

  const run = async (label: string, work: () => Promise<unknown>, downloadId?: string) => {
    if (!prepared || !canManage) return;
    const current = epoch.current;
    if (downloadId) setRequestedDownload(downloadId);
    else setBusy(true);
    try {
      await work();
    } catch (error) {
      if (current === epoch.current)
        toastManager.add({
          type: "error",
          title: label,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : String(error),
          ...(speechModelDownloadErrorDetail(error) !== undefined
            ? { data: { fullDescription: true } }
            : {}),
        });
    }
    if (current === epoch.current) {
      if (downloadId) setRequestedDownload(null);
      else setBusy(false);
      await refresh(prepared, "foreground");
    }
  };
  return {
    models,
    status,
    loading: prepared !== null && status === null && !loadFailed,
    run,
    controlsDisabled: busy || downloading || !canManage,
    canCancel: canManage && !busy,
    requestedDownload,
  };
}

type VoiceModels = ReturnType<typeof useVoiceModels>;

function SpeechModelMemoryRow({
  prepared,
  catalog: { controlsDisabled, run },
}: {
  prepared: PreparedConnection;
  catalog: VoiceModels;
}) {
  const gt = useGT();
  const [loadState, setLoadState] = useState<
    Extract<EnvironmentSpeechStatus, { supported: true }>["modelLoadState"] | null
  >();
  const advancedOpen = useAdvancedSettingsOpen();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- model memory changes on the environment while Advanced is open
  useEffect(() => {
    if (controlsDisabled || !advancedOpen) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const poll = async () => {
      const next = await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared), {
        signal,
      }).catch(() => null);
      if (signal.aborted) return;
      setLoadState(next?.supported ? (next.modelLoadState ?? null) : null);
      timer = window.setTimeout(() => void poll(), 1_000);
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [advancedOpen, controlsDisabled, prepared]);

  const description =
    loadState === "busy"
      ? gt`The speech engine is busy.`
      : loadState === "unloaded"
        ? gt`No speech model is loaded.`
        : loadState === null
          ? gt`Model memory status is unavailable.`
          : gt`The model reloads the next time you transcribe.`;
  return (
    <SettingsRow
      title={gt`Model memory`}
      description={<span aria-live="polite">{description}</span>}
      control={
        <Button
          variant="outline"
          size="sm"
          disabled={controlsDisabled || loadState !== "loaded"}
          onClick={() => {
            setLoadState(undefined);
            void run(gt`Could not unload the model`, () =>
              runEnvironmentSpeech(unloadEnvironmentSpeechModel(prepared)),
            );
          }}
        >
          <T>Unload now</T>
        </Button>
      }
    />
  );
}

/** Engine controls for the environment that runs the local model. */
function SpeechEngineRows({
  prepared,
  catalog,
}: {
  prepared: PreparedConnection;
  catalog: VoiceModels;
}) {
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useClientSettings();
  const { run, controlsDisabled, status } = catalog;
  if (!status?.supported) return null;
  const supported = status;
  return (
    <>
      <SettingsRow
        {...setting("speech-streaming")}
        title={gt`Streaming transcription`}
        devicePreference
        description={
          supported.supportsStreaming
            ? gt`Transcribe while recording. Either way, the draft updates after you stop. Turn off to transcribe after stopping, which may help when transcription falls behind.`
            : gt`This model doesn’t support native streaming.`
        }
        control={
          <Switch
            aria-label={gt`Streaming transcription`}
            disabled={!supported.supportsStreaming}
            checked={settings.speechStreaming}
            onCheckedChange={(checked) => void updateClientSettings({ speechStreaming: checked })}
          />
        }
      />
      <SettingsRow
        {...setting("speech-hardware")}
        title={gt`Hardware`}
        description={gt`Auto uses the environment’s GPU when it has one.`}
        control={
          <Select
            value={supported.acceleration}
            disabled={controlsDisabled}
            onValueChange={(value) => {
              if (value)
                void run(gt`Could not change transcription hardware`, () =>
                  runEnvironmentSpeech(
                    updateEnvironmentSpeechAcceleration(prepared, value as SpeechAcceleration),
                  ),
                );
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Transcription hardware`} className="max-w-72">
              <SelectValue>
                {supported.acceleration === "auto"
                  ? gt`Auto`
                  : supported.acceleration === "cpu"
                    ? gt`CPU`
                    : (supported.gpuDevices.find(
                        (device) => `gpu:${device.id}` === supported.acceleration,
                      )?.name ?? gt`Selected GPU`)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="auto">
                <T>Auto</T>
              </SelectItem>
              <SelectItem value="cpu">
                <T>CPU</T>
              </SelectItem>
              {supported.gpuDevices.map((device) => (
                <SelectItem key={device.id} value={`gpu:${device.id}`}>
                  {device.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        title={gt`Unload model`}
        description={gt`Release the model’s memory on the environment after it sits idle.`}
        control={
          <Select
            value={supported.modelUnloadTimeout}
            disabled={controlsDisabled}
            onValueChange={(value) => {
              if (value)
                void run(gt`Could not change when the model unloads`, () =>
                  runEnvironmentSpeech(
                    updateEnvironmentSpeechModelUnloadTimeout(
                      prepared,
                      value as SpeechModelUnloadTimeout,
                    ),
                  ),
                );
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Unload model`} className="max-w-72">
              <SelectValue>{messages(UNLOAD_LABELS[supported.modelUnloadTimeout])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {(Object.keys(UNLOAD_LABELS) as SpeechModelUnloadTimeout[]).map((timeout) => (
                <SelectItem key={timeout} value={timeout}>
                  {messages(UNLOAD_LABELS[timeout])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {supported.modelLoadState !== undefined && (
        <SpeechModelMemoryRow prepared={prepared} catalog={catalog} />
      )}
    </>
  );
}

/** One line on the model the destination uses, so the default view never needs the browser. */
function SpeechModelSummaryRow({
  prepared,
  language,
  catalog: { status, models, run, controlsDisabled, requestedDownload },
}: {
  prepared: PreparedConnection;
  /** The person's dictation language setting, which picks the model offered before any is chosen. */
  language: string;
  catalog: VoiceModels;
}) {
  const formatSize = useSpeechModelSizeFormatter();
  const gt = useGT();
  const [preferred] = useState(preferredSpeechLanguages);
  if (!status) return null;
  const title = gt({ context: "speech-to-text model setting" })`Model`;
  if (!status.supported)
    return (
      <SettingsRow
        title={title}
        description={gt`This environment can’t transcribe audio: ${{ reason: status.reason }}.`}
      />
    );
  // With nothing installed, offer what first-use setup would: a model that hears their language.
  const setupChoice =
    status.state === "missing-model"
      ? chooseSetupSpeechModel(models, {
          selectedModelId: status.modelId,
          intent: language,
          preferred,
          benchmarkTier: status.benchmarkTier,
        })
      : null;
  const listed =
    models.find((model) => model.active) ??
    setupChoice?.model ??
    models.find((model) => model.id === status.modelId);
  const model = {
    id: listed?.id ?? status.modelId,
    name: listed?.name ?? status.model,
    size: listed?.size ?? status.size,
    downloaded: listed?.downloaded ?? 0,
    state:
      listed?.id === requestedDownload && listed?.state === "downloadable"
        ? "downloading"
        : (listed?.state ?? (status.state === "missing-model" ? "downloadable" : "installed")),
  };
  // The offered model can already be on disk while the environment still points at a missing one.
  const needsSelection = model.state === "installed" && listed !== undefined && !listed.active;
  const stateLabel =
    model.state === "verifying"
      ? gt`Verifying download…`
      : model.state === "downloading"
        ? gt`${{ percent: speechModelDownloadPercent(model.downloaded, model.size) }}% downloaded`
        : model.state === "downloadable"
          ? gt`Not downloaded`
          : needsSelection
            ? null
            : gt`Ready`;
  return (
    <SettingsRow
      title={title}
      description={
        <span aria-live="polite">
          {model.name} · {formatSize(model.size)}
          {stateLabel ? (
            <>
              {" · "}
              <span>{stateLabel}</span>
            </>
          ) : null}
        </span>
      }
      control={
        model.state === "downloadable" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={controlsDisabled}
            onClick={() =>
              void run(
                gt`Could not download the model`,
                () => runEnvironmentSpeech(installEnvironmentSpeechModel(prepared, model.id)),
                model.id,
              )
            }
          >
            <DownloadIcon />
            <T>Download</T>
          </Button>
        ) : needsSelection ? (
          <Button
            size="sm"
            variant="outline"
            disabled={controlsDisabled}
            onClick={() =>
              void run(gt`Could not select the model`, () =>
                runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, model.id)),
              )
            }
          >
            <T>Use model</T>
          </Button>
        ) : null
      }
    />
  );
}

/** A titled run of rows inside Advanced; `id` keeps an older section anchor working. */
function AdvancedGroup(props: { title: string; id?: string; children: ReactNode }) {
  return (
    <SettingsSearchTarget id={props.id} role="group" aria-label={props.title}>
      <h3 className="px-3 pt-4 pb-1 text-xs font-semibold text-muted-foreground sm:px-4">
        {props.title}
      </h3>
      <div className="*:not-first:border-t *:not-first:border-border/50">{props.children}</div>
    </SettingsSearchTarget>
  );
}

function SpeechModelBrowser(props: {
  prepared: PreparedConnection;
  catalog: VoiceModels;
  testEnvironmentId: EnvironmentId;
  projectId: ProjectId | null;
  projectName: string | null;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const locale = useLocale();
  const {
    prepared,
    catalog: { status, models, run, controlsDisabled, canCancel, requestedDownload },
  } = props;
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SpeechModelSort>("recommended");
  const [downloadedOnly, setDownloadedOnly] = useState(false);
  const [existingPath, setExistingPath] = useState("");
  const canReadFiles = useEnvironmentScope(prepared.environmentId, AuthFilesystemReadScope);
  const [selection, setSelection] = useState<string[] | null>(null);
  const [preferred] = useState(preferredSpeechLanguages);
  const supportedLanguages = [...new Set(models.flatMap((model) => model.languages))];
  const defaultLanguage = preferred.find((code) => supportedLanguages.includes(code));
  const selectedLanguages = selection ?? (defaultLanguage ? [defaultLanguage] : []);
  const languages = orderSpeechLanguages(supportedLanguages, preferred, locale);
  const accuracyLanguage = selectedLanguages[0] ?? "en";
  const sortLabels: Record<SpeechModelSort, string> = {
    recommended: gt`Recommended`,
    size: gt`Smallest`,
    accuracy: gt`Most accurate`,
    speed: gt`Fastest`,
  };
  const benchmarkTier = status?.supported ? status.benchmarkTier : undefined;
  const recommendations = recommendSpeechModels(models, selectedLanguages, benchmarkTier);
  const sortedModels = filterSpeechModels(
    models,
    {
      search,
      locale,
      languages: selectedLanguages,
      downloadedOnly,
      sort,
      accuracyLanguage,
      benchmarkTier,
    },
    recommendations,
  );
  const activeModel = models.find((model) => model.active);
  const renderedModels =
    activeModel && !sortedModels.includes(activeModel)
      ? [activeModel, ...sortedModels]
      : sortedModels;

  if (!status) return null;
  if (!status.supported)
    return (
      <SettingsRow
        {...setting("speech-models")}
        title={gt`Models`}
        description={gt`This environment can’t transcribe audio: ${{ reason: status.reason }}.`}
      />
    );
  return (
    <SettingsRow
      {...setting("speech-models")}
      title={gt`Models`}
      description={gt`Grades and seconds per 30 s use Handy’s reference ${{ tier: status.benchmarkTier === "cpu" ? "CPU" : "GPU" }}, not your hardware. Select languages for balanced recommendations.`}
      className="@container/voice-models"
    >
      <ModelCatalogToolbar
        searchLabel={gt`Search transcription models`}
        search={search}
        onSearch={setSearch}
        languages={languages}
        selectedLanguages={selectedLanguages}
        onSelectLanguages={setSelection}
        sort={sort}
        sortLabels={sortLabels}
        sortMenuLabel={(value) =>
          value === "accuracy"
            ? gt`Most accurate in ${{ language: speechLanguageLabel(accuracyLanguage, locale) }}`
            : sortLabels[value]
        }
        onSort={setSort}
        downloadedOnly={downloadedOnly}
        onDownloadedOnly={setDownloadedOnly}
      />
      <div
        className="mt-2 mb-2 max-h-96 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/60"
        role="region"
        aria-label={gt`Transcription models`}
        tabIndex={0}
      >
        {sortedModels.length === 0 && (
          <p className="px-3 py-3 text-sm text-muted-foreground">
            <T>No models match.</T>
          </p>
        )}
        {renderedModels.map((model) => {
          const card: ModelCardProps = {
            model:
              model.id === requestedDownload && model.state === "downloadable"
                ? { ...model, state: "downloading" }
                : model,
            busy: controlsDisabled,
            canCancel,
            comparisonLanguages: selectedLanguages,
            recommendation: recommendations.get(model.id),
            benchmarkTier: status.benchmarkTier,
            onDownload: () =>
              void run(
                gt`Could not download the model`,
                () => runEnvironmentSpeech(downloadEnvironmentSpeechModel(prepared, model.id)),
                model.id,
              ),
            onSelect: () =>
              void run(gt`Could not select the model`, () =>
                runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, model.id)),
              ),
            onCancel: () =>
              void run(gt`Could not cancel the download`, () =>
                runEnvironmentSpeech(cancelEnvironmentSpeechModelDownload(prepared, model.id)),
              ),
            onDelete: () =>
              void run(gt`Could not delete the model`, () =>
                runEnvironmentSpeech(removeEnvironmentSpeechModel(prepared, model.id)),
              ),
          };
          return model.active ? (
            <TranscriptionTest
              key={model.id}
              card={card}
              hidden={!sortedModels.includes(model)}
              environmentId={props.testEnvironmentId}
              projectId={props.projectId}
              projectName={props.projectName}
            />
          ) : (
            <ModelCard key={model.id} {...card} />
          );
        })}
      </div>
      {status.supportsModelLinking && canReadFiles ? (
        <form
          className="mb-2 flex flex-col items-start gap-2 @min-[28rem]/voice-models:flex-row @min-[28rem]/voice-models:items-center"
          onSubmit={(event) => {
            event.preventDefault();
            void run(gt`Could not use a model from that path`, async () => {
              await runEnvironmentSpeech(linkEnvironmentSpeechModels(prepared, existingPath));
              setExistingPath("");
            });
          }}
        >
          <div className="w-full min-w-0 flex-1">
            <Input
              size="compact"
              aria-label={gt`Path to a model file or folder already on this environment`}
              placeholder={gt`Already downloaded elsewhere? Paste the model file or folder path`}
              dir="ltr"
              value={existingPath}
              onChange={(e) => setExistingPath(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={controlsDisabled || !existingPath.trim()}
          >
            <T>Use existing</T>
          </Button>
        </form>
      ) : null}
    </SettingsRow>
  );
}

function TranscriptionTest(props: {
  readonly card: ModelCardProps;
  readonly hidden: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly projectName: string | null;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const [transcript, setTranscript] = useState<string | null>(null);
  const draft = transcript ?? "";
  const [showTranscript, setShowTranscript] = useState(false);
  const draftRef = useRef(draft);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed draft to the asynchronous transcription controller
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const speech = useEnvironmentSpeechInput({
    environmentId: props.environmentId,
    projectId: props.projectId,
    projectName: props.projectName,
    ownerKey: JSON.stringify([props.environmentId, props.projectId]),
    cleanup: false,
    readDraft: () => ({
      text: draftRef.current,
      selection: { start: draftRef.current.length, end: draftRef.current.length },
    }),
    commitDraft: (text) => setTranscript(text),
  });
  return (
    <SettingsSearchTarget {...setting("transcription-test")} hidden={props.hidden}>
      <ModelCard
        {...props.card}
        stacked={showTranscript}
        testControls={
          <div className="order-last flex min-w-0 max-w-full basis-full items-center gap-1 @min-[28rem]/model:order-none @min-[28rem]/model:basis-auto">
            {speech.state.phase === "idle" ? null : (
              <ComposerSpeechControls
                state={speech.state}
                onStart={() => void speech.start()}
                onStop={() => void speech.stop()}
                onCancel={() => speech.cancel()}
                onSkipPostProcessing={() => speech.skipPostProcessing()}
              />
            )}
            {speech.available ? (
              speech.state.phase === "idle" ? (
                <Button
                  size="sm"
                  variant="outline"
                  onPointerEnter={speech.prewarm}
                  onFocus={speech.prewarm}
                  onClick={() => {
                    setShowTranscript(true);
                    void speech.start();
                  }}
                >
                  <MicIcon />
                  <T>Test model</T>
                </Button>
              ) : null
            ) : (
              <span className="text-xs text-muted-foreground">
                {speech.status?.supported === false
                  ? speech.status.reason
                  : gt`Waiting for the environment to connect`}
              </span>
            )}
          </div>
        }
      >
        {showTranscript ? (
          <div className="mt-3 flex items-start gap-3 rounded-lg border border-border/60 bg-muted/30 py-1 ps-3 pe-1">
            <div className="min-w-0 flex-1 py-1.5">
              {speech.preview || transcript !== null ? null : (
                <p className="text-xs text-muted-foreground">
                  <T>
                    Say a sentence. Cleanup is skipped, so you see exactly what the model heard.
                  </T>
                </p>
              )}
              {speech.preview || transcript !== null ? (
                <p
                  role="status"
                  aria-label={gt`Test transcript`}
                  className="select-text whitespace-pre-wrap break-words text-sm leading-relaxed"
                >
                  {speech.preview ? (
                    <>
                      {speech.preview.committed}
                      <span className="text-muted-foreground">{speech.preview.tentative}</span>
                    </>
                  ) : (
                    transcript || gt`No speech recognized. Try again.`
                  )}
                </p>
              ) : null}
            </div>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Close model test`}
              onClick={() => {
                speech.cancel();
                setShowTranscript(false);
              }}
            >
              <XIcon />
            </Button>
          </div>
        ) : null}
      </ModelCard>
      <VoiceInputSetup
        environmentId={speech.transcriptionEnvironmentId}
        open={speech.setup.open}
        step={speech.setup.step}
        status={speech.status}
        model={speech.setup.model}
        language={speech.setup.language}
        downloading={speech.setup.downloading}
        error={speech.setup.error}
        onOpenChange={speech.setup.setOpen}
        onRetryCatalog={speech.setup.retryCatalog}
        onDownload={() => void speech.setup.download()}
        onCancelDownload={() => void speech.setup.cancelDownload()}
        onStartRecording={() => void speech.setup.startRecording()}
      />
    </SettingsSearchTarget>
  );
}

export function VoiceSettingsPanel() {
  const [rawAudio, setRawAudio] = useRawAudioChoice();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const cleanupEnabled = useCleanupGrant() !== null;
  const settings = useClientSettings();
  const settingsScope = useOptionalSettingsScope();
  const destination = useVoiceTranscriptionDestination();
  const appleSpeechLocales = useAppleSpeechLocales();
  const appleSpeechLanguages =
    !appleSpeechLocales.includes(settings.speechLanguage) &&
    supportsAppleSpeechLocale(appleSpeechLocales, settings.speechLanguage)
      ? [...appleSpeechLocales, settings.speechLanguage]
      : appleSpeechLocales;
  const appleSpeechAvailable = appleSpeechLocales.length > 0;
  const appleSpeechLabel = appleSpeechAvailable
    ? APPLE_SPEECH_LABEL
    : gt`Apple Speech (unavailable)`;
  const canManageKey = useEnvironmentScope(destination.environmentId, AuthSettingsWriteScope);
  const [pendingCloud, setPendingCloud] = useState<{
    provider: CloudSpeechProvider;
    environmentId: EnvironmentId;
  } | null>(null);
  const { environments } = useEnvironments();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const [microphones, setMicrophones] = useState<BrowserMicrophone[]>([]);
  // Before the first mic press picks it, the same-machine environment is what dictation will use.
  const localDefaultPrepared = Option.getOrNull(
    usePreparedConnection(destination.localDefaultEnvironmentId ?? null),
  );
  const prepared =
    destination.cloudProvider || destination.providerInstanceId
      ? null
      : (destination.prepared ?? localDefaultPrepared);
  const catalog = useVoiceModels(prepared);

  const microphoneRefreshId = useRef(0);
  const refreshMicrophones = useStableCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const requestId = ++microphoneRefreshId.current;
    const devices = await listAudioInputs().catch(() => null);
    if (requestId !== microphoneRefreshId.current) return;
    if (devices === null) {
      setMicrophones([]);
      return;
    }
    setMicrophones(devices);
    updateMicrophoneOrder((order) => rememberMicrophones(order, devices));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to microphone device changes while settings are open
  useEffect(() => {
    queueMicrotask(() => void refreshMicrophones());
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    const onChange = () => void refreshMicrophones();
    mediaDevices.addEventListener("devicechange", onChange);
    return () => mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshMicrophones]);
  const modelStatus = catalog.status;
  const target = settingsScope?.target;
  const members = settingsScope?.scope.members;
  const project =
    members?.find(
      (member) => member.environmentId === target?.environmentId && member.id === target.projectId,
    ) ?? members?.[0];

  const order = microphoneOrder(settings);
  const selectedMicrophone = preferredMicrophoneId(order, microphones);
  const environmentChoices = environments.map((environment) => ({
    environment,
    value: JSON.stringify(["environment", environment.environmentId]),
  }));
  const cloudGroups = environments
    .filter(
      (environment) => environment.serverConfig?.environment.capabilities.cloudVoiceTranscription,
    )
    .map((environment) => ({
      environment,
      choices: CloudSpeechProvider.literals.map((provider) => ({
        environment,
        provider,
        value: JSON.stringify(["cloud", environment.environmentId, provider]),
      })),
    }));
  const cloudChoices = cloudGroups.flatMap((group) => group.choices);
  const providerGroups = environments.flatMap((environment) => {
    const presentation = presentations.get(environment.environmentId);
    const local = isClientHostEnvironment(
      environment.environmentId,
      hostEnvironmentId,
      presentation?.entry.target ?? null,
      typeof window !== "undefined" && window.desktopBridge !== undefined,
    );
    if (!local) return [];
    const choices = (providersByEnvironment.get(environment.environmentId) ?? [])
      .filter(
        (provider) =>
          provider.enabled && provider.installed && provider.supportsVoiceTranscription === true,
      )
      .map((provider) => ({
        environment,
        provider,
        value: JSON.stringify(["provider", environment.environmentId, provider.instanceId]),
      }));
    return choices.length > 0 ? [{ environment, choices }] : [];
  });
  const providerChoices = providerGroups.flatMap((group) => group.choices);
  const destinationValue = destination.device
    ? DEVICE
    : destination.cloudProvider
      ? JSON.stringify(["cloud", destination.environmentId, destination.cloudProvider])
      : destination.providerInstanceId && destination.environmentId
        ? JSON.stringify(["provider", destination.environmentId, destination.providerInstanceId])
        : destination.environmentId
          ? JSON.stringify(["environment", destination.environmentId])
          : destination.offerFirstRunSetup
            ? UNSET
            : OFF;
  const cloudEnvironment = environments.find(
    (env) => env.environmentId === pendingCloud?.environmentId,
  );
  const manageLabel = gt`Manage key`;
  const chosenEnvironment = environments.find(
    (environment) => environment.environmentId === destination.environmentId,
  );
  const chosenNativeProvider =
    destination.providerInstanceId && destination.environmentId
      ? providersByEnvironment
          .get(destination.environmentId)
          ?.find((provider) => provider.instanceId === destination.providerInstanceId)
      : undefined;
  const chosenUnsupported =
    !destination.cloudProvider &&
    !destination.providerInstanceId &&
    chosenEnvironment?.serverConfig != null &&
    chosenEnvironment.serverConfig.environment.capabilities.voiceTranscription !== true;
  const localDefaultEnvironment = environments.find(
    (environment) => environment.environmentId === destination.localDefaultEnvironmentId,
  );
  const model = prepared && modelStatus?.supported ? modelStatus : null;
  const advancedTargetIds = [
    "voice-input",
    "voice-microphone",
    "microphone-test",
    "dictation-shortcut-mode",
    "speech-silence-filtering",
    "remove-filler-words",
    "speech-streaming",
    "speech-hardware",
    "speech-models",
    "transcription-test",
    "voice-dictionary",
    "speech-project-dictionary",
    "speech-post-processing-model",
    "speech-correction-word",
  ];

  return (
    <SettingsPageContainer
      searchTargetFallbacks={{
        "speech-language":
          model || destination.cloudProvider || destination.device
            ? undefined
            : "voice-transcription-destination",
        "speech-models": prepared ? undefined : "voice-transcription-destination",
        "speech-hardware": prepared && model ? undefined : "voice-transcription-destination",
        "speech-streaming": prepared && model ? undefined : "voice-transcription-destination",
        "transcription-test": !prepared
          ? "voice-transcription-destination"
          : !model || model.state === "missing-model"
            ? "speech-models"
            : undefined,
        "speech-post-processing-model":
          cleanupEnabled && settingsScope ? undefined : "speech-post-processing",
        "speech-correction-word": cleanupEnabled ? undefined : "speech-post-processing",
      }}
    >
      <SettingsSection id="voice-transcription" title={gt`Transcription`}>
        <SettingsRow
          {...setting("voice-transcription-destination")}
          devicePreference
          title={gt`Transcribe with`}
          description={
            destination.environmentId && chosenUnsupported
              ? gt`${{ label: chosenEnvironment.label }} can’t transcribe audio locally. Choose another destination.`
              : destinationValue === UNSET && localDefaultEnvironment
                ? gt`Your first dictation uses ${{ label: localDefaultEnvironment.label }}, so audio stays on this computer.`
                : gt`Where your speech is turned into text.`
          }
          control={
            <div className="flex w-full min-w-0 items-center gap-1.5 @min-[32rem]/settings-row:w-auto">
              <Select
                value={destinationValue}
                onValueChange={(value) => {
                  if (!value) return;
                  const cloud = cloudChoices.find((choice) => choice.value === value);
                  if (cloud) {
                    setPendingCloud({
                      environmentId: cloud.environment.environmentId,
                      provider: cloud.provider,
                    });
                    return;
                  }
                  const native = providerChoices.find((choice) => choice.value === value);
                  if (native) {
                    setPendingCloud(null);
                    chooseAudioDestination({
                      kind: "provider",
                      environmentId: native.environment.environmentId,
                      providerInstanceId: native.provider.instanceId,
                    });
                    return;
                  }
                  setPendingCloud(null);
                  const chosen = environmentChoices.find((choice) => choice.value === value);
                  if (value === OFF) chooseAudioDestination(null);
                  else if (value === DEVICE) chooseAudioDestination({ kind: "device" });
                  else if (chosen)
                    chooseAudioDestination({
                      kind: "environment",
                      environmentId: chosen.environment.environmentId,
                    });
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt`Transcribe with`}
                  className="min-w-0 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:max-w-72"
                >
                  <SelectValue>
                    <span className="flex min-w-0 items-center gap-2">
                      {destination.device ? (
                        <LaptopIcon aria-hidden className="size-4" />
                      ) : destination.cloudProvider ? (
                        <CloudSpeechLogo provider={destination.cloudProvider} />
                      ) : destination.providerInstanceId ? (
                        <AudioLinesIcon aria-hidden className="size-4" />
                      ) : destination.environmentId ||
                        (destinationValue === UNSET && localDefaultEnvironment) ? (
                        <MonitorIcon aria-hidden className="size-4" />
                      ) : (
                        <MicOffIcon aria-hidden className="size-4" />
                      )}
                      <span className="truncate">
                        {destination.device ? (
                          appleSpeechLabel
                        ) : destination.cloudProvider ? (
                          <T>
                            <Var>{CLOUD_SPEECH_LABELS[destination.cloudProvider]}</Var>
                            <span className="text-muted-foreground">
                              {" "}
                              via{" "}
                              <Var>{chosenEnvironment?.label ?? gt`unavailable environment`}</Var>
                            </span>
                          </T>
                        ) : destination.providerInstanceId ? (
                          <T>
                            <Var>{chosenNativeProvider?.displayName ?? "Provider"}</Var>
                            <span className="text-muted-foreground">
                              {" "}
                              via{" "}
                              <Var>{chosenEnvironment?.label ?? gt`unavailable environment`}</Var>
                            </span>
                          </T>
                        ) : destination.environmentId ? (
                          (chosenEnvironment?.label ?? gt`Chosen environment (unavailable)`)
                        ) : destinationValue === UNSET && localDefaultEnvironment ? (
                          localDefaultEnvironment.label
                        ) : destination.offerFirstRunSetup ? (
                          gt`Not set`
                        ) : (
                          gt`Off`
                        )}
                      </span>
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value={OFF}>
                    <span className="flex items-center gap-2">
                      <MicOffIcon aria-hidden className="size-4" />
                      <T>Off</T>
                    </span>
                  </SelectItem>
                  {(appleSpeechAvailable || destination.device) && (
                    <SelectGroup>
                      <SelectGroupLabel>
                        <T>On this Mac</T>
                      </SelectGroupLabel>
                      <SelectItem value={DEVICE}>
                        <span className="flex items-center gap-2">
                          <LaptopIcon aria-hidden className="size-4" />
                          {appleSpeechLabel}
                        </span>
                      </SelectItem>
                    </SelectGroup>
                  )}
                  {providerGroups.map(({ environment, choices }) => (
                    <SelectGroup key={`provider-${environment.environmentId}`}>
                      <SelectGroupLabel>
                        <T>
                          On this computer via <Var>{environment.label}</Var>
                        </T>
                      </SelectGroupLabel>
                      {choices.map(({ value, provider }) => (
                        <SelectItem
                          key={value}
                          value={value}
                          aria-label={gt`${{ provider: provider.displayName ?? "Provider" }} via ${{ environment: environment.label }}`}
                        >
                          <span className="flex items-center gap-2">
                            <AudioLinesIcon aria-hidden className="size-4" />
                            {provider.displayName ?? <T>Provider</T>}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                  {environmentChoices.length > 0 && (
                    <SelectGroup>
                      <SelectGroupLabel>
                        <T>On an environment</T>
                      </SelectGroupLabel>
                      {environmentChoices.map(({ environment, value }) => (
                        <SelectItem key={value} value={value}>
                          <span className="flex items-center gap-2">
                            <MonitorIcon aria-hidden className="size-4" />
                            {environment.label}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  )}
                  {cloudGroups.map(({ environment, choices }) => (
                    <SelectGroup key={environment.environmentId}>
                      <SelectGroupLabel>
                        <T>
                          Cloud via <Var>{environment.label}</Var>
                        </T>
                      </SelectGroupLabel>
                      {choices.map(({ value, provider }) => (
                        <SelectItem
                          key={value}
                          value={value}
                          aria-label={gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: environment.label }}`}
                        >
                          <span className="flex items-center gap-2">
                            <CloudSpeechLogo provider={provider} />
                            {CLOUD_SPEECH_LABELS[provider]}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                  {destination.environmentId &&
                  (!chosenEnvironment ||
                    (destination.cloudProvider &&
                      !cloudChoices.some((option) => option.value === destinationValue)) ||
                    (destination.providerInstanceId &&
                      !providerChoices.some((option) => option.value === destinationValue))) ? (
                    <SelectItem value={destinationValue}>
                      {destination.providerInstanceId
                        ? gt`Chosen provider (unavailable)`
                        : gt`Chosen environment (unavailable)`}
                    </SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
              {destination.cloudProvider && chosenEnvironment && canManageKey && (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                      aria-label={manageLabel}
                      onClick={() => {
                        if (destination.cloudProvider)
                          setPendingCloud({
                            provider: destination.cloudProvider,
                            environmentId: chosenEnvironment.environmentId,
                          });
                      }}
                    >
                      <KeyRoundIcon aria-hidden className="size-4" />
                    </Button>
                  }
                  label={manageLabel}
                />
              )}
            </div>
          }
        />
        {pendingCloud && cloudEnvironment && (
          <CloudVoiceConfiguration
            key={JSON.stringify(pendingCloud)}
            provider={pendingCloud.provider}
            environment={cloudEnvironment}
            active={
              destination.environmentId === pendingCloud.environmentId &&
              destination.cloudProvider === pendingCloud.provider
            }
            close={() => setPendingCloud(null)}
          />
        )}
        {destination.cloudProvider === "openrouter" && destination.environmentId && (
          <SettingsRow
            title={gt({ context: "speech-to-text model setting" })`Model`}
            devicePreference
            description={gt`The OpenRouter model that transcribes your dictation.`}
            control={
              <div className="w-64 max-w-full">
                <OpenRouterDictationModel
                  environmentId={destination.environmentId}
                  model={destination.cloudModel ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL}
                />
              </div>
            }
          />
        )}
        {prepared ? (
          <SpeechModelSummaryRow
            prepared={prepared}
            language={settings.speechLanguage}
            catalog={catalog}
          />
        ) : null}
        {!destination.cloudProvider &&
        !destination.providerInstanceId &&
        !destination.device &&
        catalog.loading ? (
          <SettingsRow
            title={gt`Language`}
            description={gt`Checking which languages the model supports…`}
            control={<Skeleton shape="card" className="h-8 w-40 sm:h-7" />}
          />
        ) : null}
        {(model || destination.cloudProvider || destination.device) && (
          <SettingsRow
            {...setting("speech-language")}
            devicePreference
            title={gt`Language`}
            description={
              destination.device
                ? gt`Automatic uses your Mac’s language. The first use of a language downloads it.`
                : destination.cloudProvider
                  ? gt`The provider detects your language automatically.`
                  : model?.supportsLanguageDetection
                    ? gt`${{ model: model.model }} detects the language automatically.`
                    : model
                      ? gt`${{ model: model.model }} uses one fixed language.`
                      : gt`This model uses one fixed language.`
            }
            control={
              <SpeechLanguageSelect
                automaticLabel={
                  destination.device
                    ? gt({ context: "automatic language detection" })`Auto`
                    : undefined
                }
                model={
                  destination.device
                    ? { languages: appleSpeechLanguages, supportsLanguageDetection: true }
                    : destination.cloudProvider
                      ? cloudSpeechLanguagesFor(destination.cloudProvider)
                      : model
                }
              />
            }
          />
        )}
        <SettingsRow
          {...setting("speech-dictionary")}
          title={gt`Your dictionary`}
          devicePreference
          description={
            destination.providerInstanceId
              ? gt`Saved for other destinations. ${{ provider: chosenNativeProvider?.displayName ?? "Provider" }} native dictation does not accept custom hints.`
              : gt`Names and terms to spell your way, saved on this device.`
          }
        >
          <div className="mt-3 pb-2">
            <DeviceEditorLock>
              <DictionaryEditor
                label={gt`dictionary`}
                words={settings.speechCustomWords}
                onChange={(words) => void updateClientSettings({ speechCustomWords: words })}
              />
            </DeviceEditorLock>
          </div>
        </SettingsRow>
        <SettingsRow
          {...setting("speech-post-processing")}
          title={gt`Clean up transcripts`}
          devicePreference
          description={gt`Off by default. Sends the transcript and nearby draft text, never audio, to the cleanup model.`}
          control={
            <Switch
              aria-label={gt`Clean up transcripts`}
              checked={cleanupEnabled}
              onCheckedChange={chooseTranscriptCleanup}
            />
          }
        />
        <SettingsRow
          {...setting("voice-raw-audio")}
          devicePreference
          description={
            destination.providerInstanceId
              ? gt`Not available with provider-native dictation because no recording file is returned.`
              : gt`Attach a recording instead of transcribing it when the model supports audio.`
          }
          control={
            <Switch
              aria-label={gt`Raw audio`}
              disabled={destination.providerInstanceId !== undefined}
              checked={destination.providerInstanceId ? false : rawAudio === true}
              onCheckedChange={setRawAudio}
            />
          }
        />
        <AdvancedSettings targetIds={advancedTargetIds} keepsState>
          <AdvancedGroup id="voice-input" title={gt`Microphone`}>
            <SettingsRow
              {...setting("voice-microphone")}
              title={gt`Microphone`}
              description={
                destination.providerInstanceId
                  ? gt`${{ provider: chosenNativeProvider?.displayName ?? "Provider" }} uses this computer’s default microphone.`
                  : gt`Voice input uses the first connected microphone in this list.`
              }
              control={
                <SharedTooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-sm"
                      aria-label={gt`Refresh microphones`}
                      disabled={destination.providerInstanceId !== undefined}
                      onClick={() => void refreshMicrophones()}
                    >
                      <RefreshCwIcon />
                    </Button>
                  }
                  label={
                    <>
                      <T>Refresh microphones</T>
                    </>
                  }
                />
              }
            >
              <div className="mt-3 pb-2">
                {destination.providerInstanceId ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      The provider controls microphone capture and does not expose a device picker.
                    </T>
                  </p>
                ) : (
                  <DeviceEditorLock>
                    <MicrophoneOrderList order={order} devices={microphones} />
                  </DeviceEditorLock>
                )}
              </div>
            </SettingsRow>
            {destination.providerInstanceId ? null : (
              <MicrophoneTest
                key={selectedMicrophone}
                microphoneId={selectedMicrophone}
                onMicrophoneAccess={() => void refreshMicrophones()}
              />
            )}
            <SettingsRow
              {...setting("dictation-shortcut-mode")}
              title={gt`Dictation shortcut`}
              devicePreference
              description={`${messages(SHORTCUT_MODES[settings.voiceShortcutMode].hint)}.`}
              control={
                <Select
                  value={settings.voiceShortcutMode}
                  onValueChange={(value) => {
                    if (value)
                      void updateClientSettings({ voiceShortcutMode: value as VoiceShortcutMode });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Dictation shortcut mode`}>
                    <SelectValue>
                      {messages(SHORTCUT_MODES[settings.voiceShortcutMode].label)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {(Object.keys(SHORTCUT_MODES) as VoiceShortcutMode[]).map((mode) => (
                      <SelectItem key={mode} value={mode}>
                        <span className="flex flex-col">
                          {messages(SHORTCUT_MODES[mode].label)}
                          <span className="text-xs text-muted-foreground">
                            {messages(SHORTCUT_MODES[mode].hint)}
                          </span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
          </AdvancedGroup>
          <AdvancedGroup title={gt`Recognition`}>
            {model?.supportsTranslation ? (
              <SettingsRow
                title={gt`Translate to English`}
                devicePreference
                description={gt`Speak any language and get English text.`}
                control={
                  <Switch
                    aria-label={gt`Translate to English`}
                    checked={settings.speechTranslateToEnglish}
                    onCheckedChange={(checked) =>
                      void updateClientSettings({ speechTranslateToEnglish: checked })
                    }
                  />
                }
              />
            ) : null}
            <SettingsRow
              {...setting("speech-silence-filtering")}
              title={gt`Silence filtering`}
              devicePreference
              description={
                destination.device
                  ? gt`Apple Speech handles silence itself.`
                  : destination.providerInstanceId
                    ? gt`${{ provider: chosenNativeProvider?.displayName ?? "Provider" }} handles silence itself.`
                    : destination.cloudProvider === "openai"
                      ? gt`OpenAI handles silence itself.`
                      : gt`Skip silence and background noise before transcribing.`
              }
              control={
                <Switch
                  aria-label={gt`Silence filtering`}
                  disabled={
                    destination.device ||
                    destination.providerInstanceId !== undefined ||
                    destination.cloudProvider === "openai"
                  }
                  checked={settings.speechSilenceFiltering}
                  onCheckedChange={(checked) =>
                    void updateClientSettings({ speechSilenceFiltering: checked })
                  }
                />
              }
            />
            <SettingsRow
              {...setting("remove-filler-words")}
              title={gt`Remove filler words`}
              devicePreference
              description={
                destination.device
                  ? gt`Not available with Apple Speech.`
                  : destination.providerInstanceId
                    ? gt`Not available with ${{ provider: chosenNativeProvider?.displayName ?? "Provider" }} native dictation.`
                    : gt`Drop “um” and “uh” from transcripts.`
              }
              control={
                <Switch
                  aria-label={gt`Remove filler words`}
                  disabled={destination.device || destination.providerInstanceId !== undefined}
                  checked={settings.speechRemoveFillerWords}
                  onCheckedChange={(checked) =>
                    void updateClientSettings({ speechRemoveFillerWords: checked })
                  }
                />
              }
            />
            {prepared ? <SpeechEngineRows prepared={prepared} catalog={catalog} /> : null}
          </AdvancedGroup>
          {prepared && modelStatus ? (
            <AdvancedGroup title={gt`Models`}>
              <SpeechModelBrowser
                key={prepared.environmentId}
                prepared={prepared}
                catalog={catalog}
                testEnvironmentId={
                  project?.environmentId ?? target?.environmentId ?? prepared.environmentId
                }
                projectId={project?.id ?? null}
                projectName={project?.title ?? null}
              />
            </AdvancedGroup>
          ) : null}
          {settingsScope !== null ? (
            <AdvancedGroup id="voice-dictionary" title={gt`Dictionary`}>
              <ProjectDictionaryRow />
            </AdvancedGroup>
          ) : null}
          {cleanupEnabled ? (
            <AdvancedGroup title={gt`Cleanup`}>
              <SettingsRow
                title={gt`Instructions`}
                devicePreference
                description={
                  settings.speechPostProcessingPrompt.mode === "custom"
                    ? gt`Your own instructions for cleanup.`
                    : gt`Fix punctuation, numbers, lists, and spoken corrections.`
                }
                control={
                  <Select
                    value={settings.speechPostProcessingPrompt.mode}
                    onValueChange={(value) => {
                      if (value === "default" || value === "custom")
                        void updateClientSettings({
                          speechPostProcessingPrompt: {
                            mode: value,
                            customInstructions:
                              value === "custom" &&
                              !settings.speechPostProcessingPrompt.customInstructions.trim()
                                ? DEFAULT_SPEECH_POST_PROCESSING_PROMPT
                                : settings.speechPostProcessingPrompt.customInstructions,
                          },
                        });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Cleanup instructions`}>
                      <SelectValue>
                        {settings.speechPostProcessingPrompt.mode === "custom"
                          ? gt`Custom`
                          : gt`Built-in`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      <SelectItem value="default">
                        <T>Built-in</T>
                      </SelectItem>
                      <SelectItem value="custom">
                        <T>Custom</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                }
              >
                {settings.speechPostProcessingPrompt.mode === "custom" ? (
                  <div className="mt-3 pb-2">
                    <DeviceEditorLock>
                      <Textarea
                        aria-label={gt`Custom cleanup instructions`}
                        maxLength={10_000}
                        value={settings.speechPostProcessingPrompt.customInstructions}
                        onChange={(event) =>
                          void updateClientSettings({
                            speechPostProcessingPrompt: {
                              mode: "custom",
                              customInstructions: event.target.value,
                            },
                          })
                        }
                      />
                    </DeviceEditorLock>
                  </div>
                ) : null}
              </SettingsRow>
              {settingsScope !== null ? <CleanupModelRow /> : null}
              <SettingsRow
                {...setting("speech-correction-word")}
                title={gt`Correction cue`}
                devicePreference
                description={gt`The phrase you say to fix a mistake, like “scratch that”.`}
                control={
                  <Input
                    key={settings.speechCorrectionWord}
                    defaultValue={settings.speechCorrectionWord}
                    maxLength={50}
                    placeholder={gt({ context: "example voice correction cue" })`sorry`}
                    aria-label={gt`Correction cue`}
                    className="@min-[32rem]/settings-row:w-40"
                    onBlur={(event) => {
                      const next = event.target.value.trim();
                      if (next !== settings.speechCorrectionWord)
                        void updateClientSettings({ speechCorrectionWord: next });
                    }}
                  />
                }
              />
            </AdvancedGroup>
          ) : null}
        </AdvancedSettings>
      </SettingsSection>
      <ReadAloudSettingsSection />
    </SettingsPageContainer>
  );
}

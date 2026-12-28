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
import { AuthFilesystemReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS, type VoiceShortcutMode } from "@t3tools/contracts/settings";
import {
  CLOUD_SPEECH_LABELS,
  CloudSpeechProvider,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
  type SpeechAcceleration,
  type SpeechBenchmarkTier,
  type SpeechCustomWords,
  type SpeechModelUnloadTimeout,
} from "@t3tools/contracts/speech";
import * as Option from "effect/Option";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { resolveSpeechPostProcessingModelSelection } from "@t3tools/shared/serverSettings";
import {
  cloudSpeechLanguages,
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
  RefreshCwIcon,
  StarIcon,
  Trash2Icon,
  UnplugIcon,
  XIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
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
import { EMPTY_SERVER_PROVIDERS, primaryServerKeybindingsAtom } from "../../state/server";
import {
  effectiveShortcutsForCommand,
  formatShortcutKeyParts,
  shortcutContextForCommand,
} from "../../keybindings";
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
import { Kbd, KbdGroup } from "../ui/kbd";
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
import { ModelCatalogToolbar } from "./ModelCatalogToolbar";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsInertControl,
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
  ThisDeviceTag,
  useSettingsControlLock,
} from "./settingsLayout";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsStatusDot } from "./SettingsStatusDot";
import { ChoiceTileButton } from "./ChoiceTile";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { separateModelSeed, useScopedModelDisabledReason } from "./useScopedModelAvailability";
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

function ModelDownloadProgress(props: {
  readonly name: string;
  readonly percent: number;
  readonly verifying: boolean;
}) {
  const gt = useGT();
  const { name, percent } = props;
  return (
    <div className="mt-2">
      <div
        role="progressbar"
        aria-label={gt`${{ name }} download progress`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1 overflow-hidden rounded-full bg-muted forced-colors:border"
      >
        <div
          className="h-full bg-primary transition-[width] duration-200 motion-reduce:transition-none forced-colors:bg-[Highlight]"
          style={{ width: `${percent}%` }}
        />
      </div>
      <p className="mt-1 text-xs tabular-nums text-muted-foreground">
        {props.verifying ? gt`Verifying download…` : gt`${{ percent }}% downloaded`}
      </p>
    </div>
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
    <div className="@container/model py-3.5">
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
            <p className="mt-0.5 break-all text-xs text-muted-foreground">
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
            <ModelDownloadProgress
              name={model.name}
              percent={percent}
              verifying={model.state === "verifying"}
            />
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
            <span className="flex h-7 items-center gap-1.5 px-2 text-sm text-muted-foreground">
              <CheckIcon aria-hidden className="size-3.5" />
              <T>Selected</T>
            </span>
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
            placeholder={gt`Add words`}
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
                      event.currentTarget.closest<HTMLElement>("[data-workspace-area]")?.focus();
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
          ? gt`Used by everyone who dictates in ${{ label: scope.scope.label }}. Separate words with commas.`
          : gt`Used by everyone who dictates on this environment. Separate words with commas.`
      }
    >
      <div className="mt-3">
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
  const {
    environment,
    connectedEnvironments,
    configPending,
    targets: scopeTargets,
    target,
  } = useSettingsScope();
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
  const modelDisabledReason = useScopedModelDisabledReason(
    "speechPostProcessingModelSelection",
    settings,
    instanceEntries,
  );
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
      description={gt`Off uses the environment’s text generation model.`}
      control={
        connectedEnvironments.length === 0 ? (
          <span className="text-sm text-muted-foreground">
            {configPending ? <T>Loading…</T> : <T>Connect an environment first.</T>}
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
                    ? separateModelSeed({
                        key: "speechPostProcessingModelSelection",
                        targets: scopeTargets,
                        source: target,
                        settings,
                        providers: textGenerationProviders,
                        entries: instanceEntries,
                        preferred: selection,
                      })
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
  visible,
}: {
  prepared: PreparedConnection;
  catalog: VoiceModels;
  /** Folded rows stay mounted, and only a visible one needs the environment's memory state. */
  visible: boolean;
}) {
  const gt = useGT();
  const [loadState, setLoadState] = useState<
    Extract<EnvironmentSpeechStatus, { supported: true }>["modelLoadState"] | null
  >();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- model memory changes on the environment while Advanced is open
  useEffect(() => {
    if (controlsDisabled || !visible) return;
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
  }, [visible, controlsDisabled, prepared]);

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

function StreamingRow({ supported }: { supported: boolean }) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useClientSettings();
  return (
    <SettingsRow
      {...setting("speech-streaming")}
      title={gt`Streaming transcription`}
      devicePreference
      description={
        supported
          ? gt`Transcribes while you record. Turn off if it falls behind.`
          : gt`This model doesn’t support native streaming.`
      }
      control={
        <Switch
          aria-label={gt`Streaming transcription`}
          disabled={!supported}
          checked={settings.speechStreaming}
          onCheckedChange={(checked) => void updateClientSettings({ speechStreaming: checked })}
        />
      }
    />
  );
}

/** Engine controls for the environment that runs the local model. */
function SpeechEngineRows({
  prepared,
  catalog,
  visible,
}: {
  prepared: PreparedConnection;
  catalog: VoiceModels;
  visible: boolean;
}) {
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const { run, controlsDisabled, status } = catalog;
  if (!status?.supported) return null;
  const supported = status;
  return (
    <>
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
            <SelectTrigger size="sm" aria-label={gt`Transcription hardware`}>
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
        description={gt`Frees the environment’s memory when dictation is idle.`}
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
            <SelectTrigger size="sm" aria-label={gt`Unload model`}>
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
        <SpeechModelMemoryRow prepared={prepared} catalog={catalog} visible={visible} />
      )}
    </>
  );
}

/** One line on the model the destination uses, so the default view never needs the browser. */
function SpeechModelSummaryRow({
  prepared,
  language,
  catalog: { status, models, run, controlsDisabled, canCancel, requestedDownload },
  onChange,
}: {
  prepared: PreparedConnection;
  /** Goes to the models to pick another. */
  onChange: () => void;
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
  const downloading = model.state === "downloading" || model.state === "verifying";
  const ready = model.state === "installed" && !needsSelection;
  const stateLabel = model.state === "downloadable" ? gt`Not downloaded` : ready ? gt`Ready` : null;
  return (
    <SettingsRow
      title={title}
      description={
        <span>
          {model.name}, {formatSize(model.size)}
        </span>
      }
      status={
        stateLabel ? (
          <span role="status" className="flex items-center gap-1.5">
            <SettingsStatusDot tone={ready ? "success" : "muted"} />
            <span>{stateLabel}</span>
          </span>
        ) : undefined
      }
      control={
        downloading ? (
          <Button
            size="sm"
            variant="outline"
            aria-label={gt`Cancel ${{ name: model.name }} download`}
            disabled={!canCancel}
            onClick={() =>
              void run(gt`Could not cancel the download`, () =>
                runEnvironmentSpeech(cancelEnvironmentSpeechModelDownload(prepared, model.id)),
              )
            }
          >
            <T>Cancel</T>
          </Button>
        ) : model.state === "downloadable" ? (
          <Button
            size="sm"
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
        ) : (
          <Button size="sm" variant="outline" onClick={onChange}>
            <T>Change model</T>
          </Button>
        )
      }
    >
      {downloading ? (
        <ModelDownloadProgress
          name={model.name}
          percent={speechModelDownloadPercent(model.downloaded, model.size)}
          verifying={model.state === "verifying"}
        />
      ) : null}
    </SettingsRow>
  );
}

function SpeechModelBrowser(props: {
  prepared: PreparedConnection;
  catalog: VoiceModels;
  testEnvironmentId: EnvironmentId;
  projectId: ProjectId | null;
  projectName: string | null;
}) {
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
      <SettingsEmpty>
        {gt`This environment can’t transcribe audio: ${{ reason: status.reason }}.`}
      </SettingsEmpty>
    );
  return (
    <div className="@container/voice-models">
      <p className="max-w-2xl text-xs text-muted-foreground">
        {gt`Grades and speed were measured on a reference ${{ tier: status.benchmarkTier === "cpu" ? "CPU" : "GPU" }}, not on yours. Speed is the time to transcribe 30 seconds.`}
      </p>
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
        className="mt-1 divide-y divide-border/60"
        role="region"
        aria-label={gt`Transcription models`}
      >
        {sortedModels.length === 0 && (
          <p className="py-3.5 text-sm text-muted-foreground">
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
          className="flex flex-col items-start gap-2 border-t border-border/60 pt-3.5 @min-[28rem]/voice-models:flex-row @min-[28rem]/voice-models:items-center"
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
              size="sm"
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
    </div>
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

/** The keys that start dictation, beside the setting for how they behave. */
function DictationShortcutKeys() {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut = effectiveShortcutsForCommand(keybindings, "composer.dictation", {
    context: shortcutContextForCommand(keybindings, "composer.dictation"),
  })[0];
  if (!shortcut) return null;
  const parts = formatShortcutKeyParts(shortcut);
  return (
    <KbdGroup spaced dir="ltr">
      {parts.map((part, index) => (
        <Kbd variant="keycap" key={index === parts.length - 1 ? "key" : part}>
          {part}
        </Kbd>
      ))}
    </KbdGroup>
  );
}

export function VoiceSettingsPanel() {
  const subsection = useSettingsSubsection();
  const [rawAudio, setRawAudio] = useRawAudioChoice();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const locale = useLocale();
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
  const [hardwareOpen, setHardwareOpen] = useState(false);
  // Kept here, since switching destination takes the section away until its models load.
  const [modelsOpen, setModelsOpen] = useState(false);
  const [modelsOpened, setModelsOpened] = useState(false);
  if (modelsOpen && !modelsOpened) setModelsOpened(true);
  const [microphones, setMicrophones] = useState<BrowserMicrophone[]>([]);
  // Before the first mic press picks it, the same-machine environment is what dictation will use.
  const localDefaultPrepared = Option.getOrNull(
    usePreparedConnection(destination.localDefaultEnvironmentId ?? null),
  );
  const prepared = destination.cloudProvider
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
  const destinationValue = destination.device
    ? DEVICE
    : destination.cloudProvider
      ? JSON.stringify(["cloud", destination.environmentId, destination.cloudProvider])
      : destination.environmentId
        ? JSON.stringify(["environment", destination.environmentId])
        : destination.offerFirstRunSetup
          ? UNSET
          : OFF;
  // Without a same-machine default, the first dictation has nowhere to go until someone picks.
  const firstChoices =
    destinationValue === UNSET && !destination.localDefaultEnvironmentId
      ? environmentChoices.filter(
          ({ environment }) =>
            environment.serverConfig?.environment.capabilities.voiceTranscription === true,
        )
      : [];
  const offerDevice =
    destinationValue === UNSET && !destination.localDefaultEnvironmentId && appleSpeechAvailable;
  const cloudEnvironment = environments.find(
    (env) => env.environmentId === pendingCloud?.environmentId,
  );
  const manageLabel = gt`Manage key`;
  const chosenEnvironment = environments.find(
    (environment) => environment.environmentId === destination.environmentId,
  );
  const chosenUnsupported =
    !destination.cloudProvider &&
    chosenEnvironment?.serverConfig != null &&
    chosenEnvironment.serverConfig.environment.capabilities.voiceTranscription !== true;
  const localDefaultEnvironment = environments.find(
    (environment) => environment.environmentId === destination.localDefaultEnvironmentId,
  );
  const model = prepared && modelStatus?.supported ? modelStatus : null;
  const engineEnvironmentLabel = environments.find(
    (environment) => environment.environmentId === prepared?.environmentId,
  )?.label;
  const hasFixedLanguage =
    model !== null && !model.supportsLanguageDetection && (model.languages?.length ?? 0) === 1;
  const isScoped = settingsScope !== null;
  const advancedChanged = [
    settings.speechSilenceFiltering !== DEFAULT_CLIENT_SETTINGS.speechSilenceFiltering
      ? gt`Silence filtering`
      : null,
    settings.speechRemoveFillerWords !== DEFAULT_CLIENT_SETTINGS.speechRemoveFillerWords
      ? gt`Remove filler words`
      : null,
    model && settings.speechStreaming !== DEFAULT_CLIENT_SETTINGS.speechStreaming
      ? gt`Streaming transcription`
      : null,
    rawAudio === true ? setting("voice-raw-audio").title : null,
  ].filter((title) => title !== null);
  const openModels = () => {
    setModelsOpen(true);
    // The panel unfolds after this commit, so the section reaches the top once it has height.
    requestAnimationFrame(() =>
      document.getElementById(setting("speech-models").id)?.scrollIntoView({ block: "start" }),
    );
  };

  return (
    <SettingsPageContainer
      searchTargetFallbacks={{
        "speech-language":
          model || destination.cloudProvider || destination.device
            ? undefined
            : "voice-transcription-destination",
        "speech-translate-to-english":
          prepared && (catalog.loading || model?.supportsTranslation)
            ? undefined
            : "voice-transcription-destination",
        "speech-models": prepared && modelStatus ? undefined : "voice-transcription-destination",
        "speech-hardware": prepared && model ? undefined : "voice-transcription-destination",
        "speech-streaming": prepared && model ? undefined : "voice-transcription-destination",
        "transcription-test": !prepared
          ? "voice-transcription-destination"
          : !modelsOpen || !model || model.state === "missing-model"
            ? "speech-models"
            : undefined,
        "speech-post-processing-model":
          cleanupEnabled && settingsScope ? undefined : "speech-post-processing",
        "speech-correction-word": cleanupEnabled ? undefined : "speech-post-processing",
      }}
    >
      <SettingsSection {...subsection("voice-transcription")}>
        <SettingsRow
          {...setting("voice-transcription-destination")}
          devicePreference
          title={gt`Transcribe with`}
          description={
            destination.environmentId && chosenUnsupported
              ? gt`${{ label: chosenEnvironment.label }} can’t transcribe audio locally. Choose another destination.`
              : destinationValue === UNSET && localDefaultEnvironment
                ? gt`Your first dictation uses ${{ label: localDefaultEnvironment.label }}, so audio stays on this computer.`
                : (offerDevice || firstChoices.length > 0) && cloudChoices.length > 0
                  ? gt`Start with one of these, or choose a cloud provider from the menu.`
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
                  className="@min-[32rem]/settings-row:w-68!"
                >
                  <SelectValue>
                    <span className="flex min-w-0 items-center gap-2">
                      {destination.device ? (
                        <LaptopIcon aria-hidden className="size-4" />
                      ) : destination.cloudProvider ? (
                        <CloudSpeechLogo provider={destination.cloudProvider} />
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
                  {environmentChoices.length > 0 && (
                    <SelectGroup>
                      <SelectGroupLabel>
                        <T>On an environment</T>
                      </SelectGroupLabel>
                      {environmentChoices.map(({ environment, value }) => (
                        <SelectItem key={value} value={value}>
                          <span className="flex min-w-0 items-center gap-2">
                            <MonitorIcon aria-hidden className="size-4 shrink-0" />
                            <span className="truncate">{environment.label}</span>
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
                      !cloudChoices.some((option) => option.value === destinationValue))) ? (
                    <SelectItem value={destinationValue}>
                      <T>Chosen environment (unavailable)</T>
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
        >
          {offerDevice || firstChoices.length > 0 ? (
            <div className="mt-3">
              <DeviceEditorLock>
                <div className="grid gap-2 @min-[32rem]/settings-row:grid-cols-2">
                  {offerDevice ? (
                    <ChoiceTileButton
                      icon={<LaptopIcon aria-hidden />}
                      title={appleSpeechLabel}
                      detail={<T>On this Mac</T>}
                      onClick={() => chooseAudioDestination({ kind: "device" })}
                    />
                  ) : null}
                  {firstChoices.map(({ environment, value }) => (
                    <ChoiceTileButton
                      key={value}
                      icon={<MonitorIcon aria-hidden />}
                      title={environment.label}
                      onClick={() =>
                        chooseAudioDestination({
                          kind: "environment",
                          environmentId: environment.environmentId,
                        })
                      }
                    />
                  ))}
                </div>
              </DeviceEditorLock>
            </div>
          ) : null}
        </SettingsRow>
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
              <div className="w-full @min-[32rem]/settings-row:w-52">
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
            onChange={openModels}
          />
        ) : null}
        {!destination.cloudProvider && !destination.device && catalog.loading ? (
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
                      ? hasFixedLanguage
                        ? gt`${{ model: model.model }} only understands ${{ language: speechLanguageLabel(model.languages![0]!, locale) }}. Change the model for another language.`
                        : gt`${{ model: model.model }} doesn’t detect the language, so choose the one you speak.`
                      : gt`This model uses one fixed language.`
            }
            control={
              hasFixedLanguage ? undefined : (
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
                        ? cloudSpeechLanguages
                        : model
                  }
                />
              )
            }
          />
        )}
        {model?.supportsTranslation ? (
          <SettingsRow
            {...setting("speech-translate-to-english")}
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
          {...setting("dictation-shortcut-mode")}
          title={gt`Dictation shortcut`}
          badge={<DictationShortcutKeys />}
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
      </SettingsSection>

      <SettingsSection
        {...subsection("voice-input")}
        titleAction={<ThisDeviceTag />}
        headerAction={
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-sm"
                aria-label={gt`Refresh microphones`}
                onClick={() => void refreshMicrophones()}
              >
                <RefreshCwIcon />
              </Button>
            }
            label={<T>Refresh microphones</T>}
          />
        }
        description={gt`Dictation uses the first one that is connected.`}
      >
        <SettingsSearchTarget
          id={setting("voice-microphone").id}
          className="@container/settings-row"
        >
          <DeviceEditorLock>
            <MicrophoneOrderList order={order} devices={microphones} />
          </DeviceEditorLock>
        </SettingsSearchTarget>
        <MicrophoneTest
          key={selectedMicrophone}
          microphoneId={selectedMicrophone}
          onMicrophoneAccess={() => void refreshMicrophones()}
        />
      </SettingsSection>

      <SettingsSection {...subsection("voice-dictionary")}>
        <SettingsRow
          {...setting("speech-dictionary")}
          title={gt`Your dictionary`}
          devicePreference
          description={gt`Names and terms to spell your way, separated by commas. Saved on this device.`}
        >
          <div className="mt-3">
            <DeviceEditorLock>
              <DictionaryEditor
                label={gt`dictionary`}
                words={settings.speechCustomWords}
                onChange={(words) => void updateClientSettings({ speechCustomWords: words })}
              />
            </DeviceEditorLock>
          </div>
        </SettingsRow>
        {isScoped ? <ProjectDictionaryRow /> : null}
      </SettingsSection>

      <SettingsSection {...subsection("voice-cleanup")}>
        <SettingsRow
          {...setting("speech-post-processing")}
          title={gt`Clean up transcripts`}
          devicePreference
          description={gt`Sends the transcript and nearby draft text, never audio, to the cleanup model.`}
          control={
            <Switch
              aria-label={gt`Clean up transcripts`}
              checked={cleanupEnabled}
              onCheckedChange={chooseTranscriptCleanup}
            />
          }
        />
        {cleanupEnabled ? (
          <>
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
                <div className="mt-3">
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
            {isScoped ? <CleanupModelRow /> : null}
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
          </>
        ) : null}
      </SettingsSection>

      {prepared && modelStatus ? (
        <SettingsSection
          {...setting("speech-models")}
          collapsible
          summary={
            catalog.models.length > 0
              ? gt`${plural(
                  { count: catalog.models.length },
                  {
                    one: part`${{ count: catalog.models.length }} model`,
                    other: part`${{ count: catalog.models.length }} models`,
                  },
                )}`
              : undefined
          }
          open={modelsOpen}
          onOpenChange={setModelsOpen}
        >
          {/* Built on first opening, then kept, so a running model test survives a fold. */}
          {modelsOpened ? (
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
          ) : null}
        </SettingsSection>
      ) : null}

      {prepared && model ? (
        <SettingsSection
          id="voice-hardware"
          title={
            engineEnvironmentLabel
              ? gt`Hardware on ${{ environment: engineEnvironmentLabel }}`
              : gt`Hardware`
          }
          collapsible
          open={hardwareOpen}
          onOpenChange={setHardwareOpen}
        >
          <SpeechEngineRows prepared={prepared} catalog={catalog} visible={hardwareOpen} />
        </SettingsSection>
      ) : null}

      <SettingsSection
        {...subsection("voice-advanced")}
        collapsible
        summary={
          advancedChanged.length > 0
            ? gt`Changed: ${{ settings: advancedChanged.join(", ") }}`
            : undefined
        }
      >
        <SettingsRow
          {...setting("speech-silence-filtering")}
          title={gt`Silence filtering`}
          devicePreference
          description={
            destination.device
              ? gt`Apple Speech handles silence itself.`
              : destination.cloudProvider === "openai"
                ? gt`OpenAI handles silence itself.`
                : gt`Skip silence and background noise before transcribing.`
          }
          control={
            <Switch
              aria-label={gt`Silence filtering`}
              disabled={destination.device || destination.cloudProvider === "openai"}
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
              : gt`Drop “um” and “uh” from transcripts.`
          }
          control={
            <Switch
              aria-label={gt`Remove filler words`}
              disabled={destination.device}
              checked={settings.speechRemoveFillerWords}
              onCheckedChange={(checked) =>
                void updateClientSettings({ speechRemoveFillerWords: checked })
              }
            />
          }
        />
        <SettingsRow
          {...setting("voice-raw-audio")}
          devicePreference
          description={gt`Attach the recording instead of transcribing it, for models that hear audio.`}
          control={
            <Switch
              aria-label={gt`Raw audio`}
              checked={rawAudio === true}
              onCheckedChange={setRawAudio}
            />
          }
        />
        {model ? <StreamingRow supported={model.supportsStreaming === true} /> : null}
      </SettingsSection>

      <ReadAloudSettingsSection />
    </SettingsPageContainer>
  );
}

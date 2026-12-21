import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechApiKey,
  CloudSpeechModelId,
  CloudSpeechProvider,
  formatVertexSpeechCredential,
  isSecretReference,
  isValidVertexProjectId,
  VERTEX_SPEECH_LOCATIONS,
  type CloudSpeechModel,
  type EnvironmentId,
  type EnvironmentSpeechModel,
  type SecretProviderId,
  type SettingsSecretValue,
  type SpeechBenchmarkTier,
  type VertexSpeechLocation,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { chooseSetupSpeechModel, speechModelDownloadPercent } from "@t3tools/shared/speech";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg, part, plural, type Msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/server.ts";
import {
  cancelVoiceModelDownload,
  chooseVoiceDestination,
  cloudVoiceConnectionAtom,
  cloudVoiceKeysAtom,
  cloudVoiceModelsAtom,
  type CloudVoiceDestination,
  getNativeVoice,
  installVoiceModel,
  pendingCloudVoiceChoice,
  removeVoiceModel,
  selectVoiceModel,
  setCloudVoiceKey,
  unloadVoiceModel,
  voiceBenchmarksAtom,
  voiceConnectionAtom,
  voiceGrantAtom,
  voiceModelsAtom,
  voiceStatusAtom,
} from "../../state/voice.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, confirmAlert, promptSecret } from "../../ui/uikit.ts";
import {
  isMicrophoneDevice,
  type MicrophoneEntry,
  type MicrophoneKind,
  microphoneEntryKey,
  rememberMicrophones,
} from "../voice/microphonePriority.ts";
import { deviceMicrophoneOrder, useLocalSpeechAvailable } from "../voice/voiceSession.ts";
import {
  ActionRow,
  ChoiceRow,
  ConfirmRow,
  Note,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";

const isDownloading = (model: EnvironmentSpeechModel) =>
  model.state === "downloading" || model.state === "verifying";

const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const MODEL_ROWS = 6;

const MICROPHONE_KINDS: Record<
  MicrophoneKind,
  {
    readonly label: string | Msg;
    readonly row: string;
    readonly rowDescription: string;
    readonly icon: string;
  }
> = {
  wired: {
    label: msg({ context: "microphone connection type" })`Wired`,
    row: msg("Other wired"),
    rowDescription: msg("Headsets and USB microphones not listed here"),
    icon: "cable.connector",
  },
  bluetooth: {
    label: msg("Bluetooth"),
    row: msg("Other Bluetooth"),
    rowDescription:
      Platform.OS === "android"
        ? msg("Earbuds, headsets, and cars, including Android Auto, not listed here")
        : msg("AirPods, headsets, and cars not listed here"),
    icon: "headphones",
  },
  builtIn: {
    label: msg({ context: "microphone connection type" })`Built-in`,
    row: msg("Built-in microphone"),
    rowDescription: msg("The microphone on this device"),
    icon: "iphone",
  },
  carPlay: {
    label: "CarPlay",
    row: "CarPlay",
    rowDescription: msg("The car’s microphone"),
    icon: "car",
  },
};

function readMicPermission(): string {
  try {
    return getNativeVoice().microphonePermission();
  } catch {
    return "undetermined";
  }
}

async function saveVoiceDestination(
  environmentId: EnvironmentId | null,
  m: ReturnType<typeof useMessages>,
) {
  try {
    await chooseVoiceDestination(environmentId);
  } catch {
    alert(
      m(msg("Could not save transcription choice")),
      m(
        msg(
          "Dictation on an environment is off for this session. Save again before closing the app, or your previous choice may return when it restarts.",
        ),
      ),
    );
  }
}

function EnvironmentDestinationRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
  readonly connected: boolean;
  readonly selected: boolean;
  readonly onOpenCloud: () => void;
}) {
  const m = useMessages();
  const local = useAtomValue(voiceConnectionAtom(props.environmentId)) !== null;
  const cloud = useAtomValue(cloudVoiceConnectionAtom(props.environmentId)) !== null;
  const usable = local || cloud;

  return (
    <ChoiceRow
      title={props.label}
      selected={props.selected}
      disabled={!usable}
      description={
        !props.connected
          ? m(msg("Not connected"))
          : !usable
            ? m(msg("Transcription unavailable"))
            : (props.displayUrl ?? m(msg("Send finished recordings to this environment.")))
      }
      onPress={() => {
        if (props.selected) return;
        if (!local) {
          props.onOpenCloud();
          return;
        }
        void confirmAlert({
          title: m(msg`Send microphone audio to ${{ environment: props.label }}?`),
          message: m(
            msg`Finished recordings will be sent to ${{ destination: props.displayUrl ?? props.label }} for transcription. You can switch back to This device at any time.`,
          ),
          confirmTitle: m(msg("Use environment")),
        }).then((confirmed) => {
          if (confirmed) void saveVoiceDestination(props.environmentId, m);
        });
      }}
    />
  );
}

function LocalModelMethodRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly onOpenModels: () => void;
}) {
  const m = useMessages();
  const connection = useAtomValue(voiceConnectionAtom(props.environmentId));
  const status = AsyncResult.getOrElse(
    useAtomValue(voiceStatusAtom(props.environmentId)),
    () => null,
  );
  const models =
    AsyncResult.getOrElse(useAtomValue(voiceModelsAtom(props.environmentId)), () => null)?.models ??
    [];
  const canManage = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);

  if (!connection || !status || !status.supported) {
    return (
      <ChoiceRow
        title={m(msg("Local model"))}
        description={
          !connection
            ? m(msg("Not available on this environment"))
            : status?.supported === false
              ? status.reason
              : m(msg("Checking…"))
        }
        selected={props.selected}
        disabled
        onPress={() => {}}
      />
    );
  }

  const active = status.state === "missing-model" ? null : status;
  const pending = models.find(isDownloading);
  const description = pending
    ? pending.state === "verifying"
      ? m(msg`Verifying ${{ model: pending.name }}…`)
      : m(
          msg`Downloading ${{ model: pending.name }} · ${{ percent: speechModelDownloadPercent(pending.downloaded ?? 0, pending.size) }}%`,
        )
    : active
      ? m(msg`Local model · ${{ size: formatBytes(active.size) }}`)
      : canManage
        ? m(msg("No model installed · Choose one to download"))
        : m(
            msg`No model installed · Add one using ${{ product: "T3 Code" }} on ${{ environment: props.label }}`,
          );

  return (
    <GroupedRow
      icon="waveform"
      title={active?.model ?? m(msg("Local model"))}
      subtitle={description}
      detail={props.selected ? m(msg("Selected")) : undefined}
      chevron
      onPress={() => {
        if (!props.selected) props.onSelect();
        if (props.selected || !active) props.onOpenModels();
      }}
    />
  );
}

/** Frees the environment's loaded model on demand; it stays installed and reloads on next use. */
function ModelMemorySection(props: { readonly environmentId: EnvironmentId }) {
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
  const [busy, setBusy] = useState(false);
  const disabled = !canManage || busy || models.some(isDownloading);
  const loadState = status?.supported ? status.modelLoadState : undefined;
  const tracked = status?.supported === true && status.modelLoadState !== undefined;

  // The environment changes model memory on its own (idle unload, dictation), so poll while
  // shown, one request at a time: refreshing cancels a pending one.
  useEffect(() => {
    if (!tracked || disabled || !focused || statusResult.waiting) return;
    const timer = setTimeout(refreshStatus, 1_000);
    return () => clearTimeout(timer);
  }, [tracked, disabled, focused, statusResult.waiting, refreshStatus]);

  if (connection === null || !tracked) return null;

  const unload = async () => {
    if (disabled) return;
    setBusy(true);
    const result = await runAtomCommand(appAtomRegistry, unloadVoiceModel, connection);
    setBusy(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      alert(
        m(msg("Could not unload the model")),
        failure instanceof Error
          ? (errorDisplayMessage(failure) ?? failure.message)
          : String(failure),
      );
    }
    refreshStatus();
  };

  return (
    <GroupedSection
      title={m(msg("Model memory"))}
      footer={
        loadState === "busy"
          ? m(msg("The speech engine is busy."))
          : loadState === "unloaded"
            ? m(msg("No speech model is loaded."))
            : m(msg("The model reloads the next time you transcribe."))
      }
    >
      <ActionRow
        icon="brain"
        title={m(msg("Unload now"))}
        busy={busy}
        disabled={disabled || loadState !== "loaded"}
        onPress={() => void unload()}
      />
    </GroupedSection>
  );
}

function MicrophoneOrderRow(props: {
  readonly entry: MicrophoneEntry;
  readonly position: number;
  readonly count: number;
  readonly onMove: (steps: number) => void;
  readonly onForget: (() => void) | undefined;
}) {
  const m = useMessages();
  const theme = useTheme();
  const kind = MICROPHONE_KINDS[props.entry.kind];
  const title = isMicrophoneDevice(props.entry) ? props.entry.name : m(kind.row);
  const subtitle = isMicrophoneDevice(props.entry) ? m(kind.label) : m(kind.rowDescription);
  const canUp = props.position > 1;
  const canDown = props.position < props.count;

  const openActions = () => {
    const actions: Array<{ readonly title: string; readonly run: () => void }> = [];
    if (canUp) actions.push({ title: m(msg("Move up")), run: () => props.onMove(-1) });
    if (canDown) actions.push({ title: m(msg("Move down")), run: () => props.onMove(1) });
    if (props.onForget) {
      actions.push({
        title: m(msg({ context: "verb, forget a microphone" })`Forget`),
        run: props.onForget,
      });
    }
    if (actions.length === 0) return;
    void chooseOption(
      title,
      actions.map((action) => ({ title: action.title, selected: false })),
    ).then((index) => {
      actions[index]?.run();
    });
  };

  const row = (
    <GroupedRow
      icon={kind.icon}
      title={title}
      subtitle={subtitle}
      detail={`#${props.position}`}
      onPress={openActions}
    />
  );

  if (!props.onForget) return row;
  const forgetLabel = m(msg({ context: "verb, forget a microphone" })`Forget`);
  return (
    <SwipeActions
      actions={[
        {
          id: "forget",
          title: forgetLabel,
          accessibilityLabel: m(msg`Forget ${{ title }}`),
          systemImage: "trash",
          tone: "danger",
        },
      ]}
      resetKey={microphoneEntryKey(props.entry)}
      background={theme.groupedCard}
      onAction={(id) => {
        if (id === "forget") props.onForget?.();
      }}
    >
      {row}
    </SwipeActions>
  );
}

/** The device's language, which the recommended model must transcribe. */
const deviceSpeechLanguage = () =>
  new Intl.DateTimeFormat().resolvedOptions().locale.split("-")[0]!.toLowerCase();

/** What the environment's local model will do now, with the one step it needs next. */
function EnvironmentVoiceStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onOpenModels: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const connection = useAtomValue(voiceConnectionAtom(props.environmentId));
  const statusAtom = voiceStatusAtom(props.environmentId);
  const status = AsyncResult.getOrElse(useAtomValue(statusAtom), () => null);
  const refreshStatus = useAtomRefresh(statusAtom);
  const modelsAtom = voiceModelsAtom(props.environmentId);
  const models = AsyncResult.getOrElse(useAtomValue(modelsAtom), () => null)?.models ?? [];
  const refreshModels = useAtomRefresh(modelsAtom);
  const canManage = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const [requested, setRequested] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = models.find((model) => isDownloading(model) || model.id === requested);
  const polling = pending !== undefined || requested !== null;

  // The environment reports download progress only when asked, so poll while one runs.
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(refreshModels, 1_000);
    return () => clearInterval(timer);
  }, [polling, refreshModels]);

  if (!connection || !status || !status.supported) {
    return (
      <GroupedRow
        icon="waveform"
        title={m(msg("Local model"))}
        subtitle={
          !connection
            ? m(msg("Not available on this environment"))
            : status?.supported === false
              ? status.reason
              : m(msg("Checking…"))
        }
      />
    );
  }

  const run = async <A, E>(
    command: AtomCommand<
      { readonly prepared: NonNullable<typeof connection>; readonly modelId: string },
      A,
      E
    >,
    modelId: string,
  ) => {
    setRequested(modelId);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, command, {
      prepared: connection,
      modelId,
    });
    setRequested(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure) ?? failure.message)
          : String(failure),
      );
    }
    refreshModels();
    refreshStatus();
  };

  const errorNote = error === null ? null : <TextBlock tone="danger" lines={[error]} />;
  if (pending) {
    return (
      <>
        <GroupedRow
          icon="waveform"
          title={pending.name}
          subtitle={
            pending.state === "verifying"
              ? m(msg`Verifying ${{ model: pending.name }}…`)
              : m(
                  msg`Downloading ${{ model: pending.name }} · ${{ percent: speechModelDownloadPercent(pending.downloaded ?? 0, pending.size) }}%`,
                )
          }
        />
        {isDownloading(pending) ? (
          <ActionRow
            icon="xmark.circle"
            title={m(msg("Cancel download"))}
            disabled={!canManage}
            onPress={() => void run(cancelVoiceModelDownload, pending.id)}
          />
        ) : null}
        {errorNote}
      </>
    );
  }
  // The polled list sees a model chosen elsewhere before the status is asked again.
  const active =
    models.find((model) => model.active && model.state === "installed")?.name ??
    (status.state !== "missing-model" ? status.model : undefined);
  if (active !== undefined) {
    return (
      <GroupedRow
        icon="waveform"
        title={active}
        subtitle={m(msg`Ready on ${{ environment: props.label }}`)}
        chevron
        onPress={props.onOpenModels}
      />
    );
  }
  if (!canManage) {
    return (
      <GroupedRow
        icon="waveform"
        title={m(msg("Local model"))}
        subtitle={m(
          msg`No model installed · Add one using ${{ product: "T3 Code" }} on ${{ environment: props.label }}`,
        )}
      />
    );
  }
  return (
    <>
      <RecommendedModelRows
        environmentId={props.environmentId}
        selectedModelId={status.modelId}
        benchmarkTier={status.benchmarkTier}
        locale={locale}
        disabled={requested !== null}
        // One install at a time; Cancel still has to get through while it runs.
        onDownload={(modelId) => {
          if (requested === null) void run(installVoiceModel, modelId);
        }}
        onOpenModels={props.onOpenModels}
      />
      {errorNote}
    </>
  );
}

/** Offers the model the device language needs, so setup takes one tap. */
function RecommendedModelRows(props: {
  readonly environmentId: EnvironmentId;
  readonly selectedModelId: string;
  readonly benchmarkTier: SpeechBenchmarkTier;
  readonly locale: string;
  readonly disabled: boolean;
  readonly onDownload: (modelId: string) => void;
  readonly onOpenModels: () => void;
}) {
  const m = useMessages();
  const catalog = AsyncResult.getOrElse(
    useAtomValue(voiceBenchmarksAtom(props.environmentId)),
    () => null,
  );
  const language = deviceSpeechLanguage();
  const choice = catalog
    ? chooseSetupSpeechModel(catalog.models, {
        selectedModelId: props.selectedModelId,
        intent: "auto",
        preferred: [language],
        benchmarkTier: props.benchmarkTier,
      })
    : undefined;
  if (!choice) {
    return (
      <GroupedRow
        icon="waveform"
        title={m(msg("Local model"))}
        subtitle={m(msg("No model installed · Choose one to download"))}
        chevron
        onPress={props.onOpenModels}
      />
    );
  }
  const size = formatBytes(choice.model.size);
  return (
    <>
      <GroupedRow
        icon="waveform"
        title={choice.model.name}
        subtitle={
          choice.language
            ? m(
                msg`Recommended for ${{ language: speechLanguageLabel(choice.language, props.locale) }} · ${{ size }}`,
              )
            : size
        }
      />
      <ConfirmRow
        icon="arrow.down.circle"
        title={m(msg({ context: "verb" })`Download`)}
        confirmTitle={m(msg`Download ${{ size }} and use it for transcription?`)}
        disabled={props.disabled}
        onConfirm={() => props.onDownload(choice.model.id)}
      />
    </>
  );
}

function CloudVoiceStatus(props: {
  readonly destination: CloudVoiceDestination;
  readonly label: string;
}) {
  const m = useMessages();
  const usable = useAtomValue(cloudVoiceConnectionAtom(props.destination.environmentId)) !== null;
  return (
    <GroupedRow
      icon="cloud"
      title={`${CLOUD_SPEECH_LABELS[props.destination.provider]}${
        props.destination.provider === "openrouter" ? ` · ${props.destination.model}` : ""
      }`}
      subtitle={
        usable
          ? m(msg`Audio is sent through ${{ environment: props.label }} using its API key.`)
          : m(msg("Not connected"))
      }
    />
  );
}

/** Where the chosen environment's models and cloud provider are managed. */
function EnvironmentMethodSections(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly cloudCapable: boolean;
  readonly activeKind: "environment" | "cloud" | null;
  readonly activeCloud: {
    readonly provider: CloudSpeechProvider;
    readonly model?: CloudSpeechModelId;
  } | null;
  readonly onSelectLocal: () => void;
  readonly onOpenModels: () => void;
  readonly onOpenCloud: () => void;
}) {
  const m = useMessages();
  const cloudUsable = useAtomValue(cloudVoiceConnectionAtom(props.environmentId)) !== null;

  // SettingsPage spaces only its own blocks, and this component is one block.
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection title={m(msg("Models"))}>
        <LocalModelMethodRow
          environmentId={props.environmentId}
          label={props.label}
          selected={props.activeKind === "environment"}
          onSelect={props.onSelectLocal}
          onOpenModels={props.onOpenModels}
        />
      </GroupedSection>
      <ModelMemorySection environmentId={props.environmentId} />
      {props.cloudCapable ? (
        <GroupedSection title={m(msg("Cloud provider"))}>
          <GroupedRow
            icon="cloud"
            title={m(msg("Cloud provider"))}
            subtitle={
              props.activeCloud
                ? `${CLOUD_SPEECH_LABELS[props.activeCloud.provider]}${
                    props.activeCloud.provider === "openrouter" && props.activeCloud.model
                      ? ` · ${props.activeCloud.model}`
                      : ""
                  }`
                : cloudUsable
                  ? m(msg("Use your own API key"))
                  : m(msg("Not connected"))
            }
            detail={props.activeCloud ? m(msg("Selected")) : undefined}
            chevron={cloudUsable}
            onPress={cloudUsable ? props.onOpenCloud : undefined}
          />
        </GroupedSection>
      ) : null}
    </View>
  );
}

function useGrantEnvironment() {
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()];
  const grant = useAtomValue(voiceGrantAtom);
  const grantEnvironment = grant
    ? presentations.find(
        (entry) => entry.entry.target.environmentId === grant.destination.environmentId,
      )
    : undefined;
  return { presentations, grant, grantEnvironment };
}

export function VoiceScreen() {
  const m = useMessages();
  const dictationEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.dictationEnabled);
  const rawAudioEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.rawAudioEnabled);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { presentations, grant, grantEnvironment } = useGrantEnvironment();
  const [permission, setPermission] = useState(readMicPermission);
  const localSpeechAvailable = useLocalSpeechAvailable();
  const destination = grant?.destination ?? null;
  const grantEnvironmentId = grantEnvironment?.entry.target.environmentId ?? null;
  const grantLabel = grantEnvironment?.entry.target.label ?? "";

  async function saveToggle(key: "dictationEnabled" | "rawAudioEnabled", value: boolean) {
    try {
      await savePreferences({ [key]: value });
    } catch {
      if (readPreferences()[key] !== value) return;
      const retry = await confirmAlert({
        title: m(msg("Could not save settings")),
        message: key === "dictationEnabled" ? m(msg("Enable dictation")) : m(msg("Raw audio")),
        confirmTitle: m(msg("Retry")),
      });
      if (retry && readPreferences()[key] === value) void saveToggle(key, value);
    }
  }

  return (
    <SettingsPage>
      <GroupedSection>
        <ToggleRow
          title={m(msg("Enable dictation"))}
          value={dictationEnabled}
          disabled={!preferencesLoaded}
          onChange={(value) => void saveToggle("dictationEnabled", value)}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Transcribe on"))}>
        <ChoiceRow
          title={m(msg("This device"))}
          description={m(msg("Audio stays on this device and is transcribed here."))}
          selected={grant === null}
          onPress={() => void saveVoiceDestination(null, m)}
        />
        {presentations.map((env) => {
          const envId = env.entry.target.environmentId;
          const displayUrl = connectionCatalogDisplayUrl(env.entry);
          return (
            <EnvironmentDestinationRow
              key={envId}
              environmentId={envId}
              label={env.entry.target.label}
              displayUrl={displayUrl}
              connected={env.connection.phase === "connected"}
              selected={grant?.destination.environmentId === envId}
              onOpenCloud={() => navigation.push("CloudVoice", { environmentId: envId })}
            />
          );
        })}
        {grant !== null && grantEnvironment === undefined ? (
          <ChoiceRow
            title={m(msg("Previously selected environment"))}
            description={m(msg("No longer paired"))}
            selected
            disabled
            onPress={() => {}}
          />
        ) : null}
      </GroupedSection>

      {destination === null ? (
        <GroupedSection
          {...(localSpeechAvailable
            ? {}
            : {
                footer:
                  Platform.OS === "android"
                    ? m(
                        msg(
                          "On-device transcription is not available on this device. Choose a connected environment above to transcribe with a local server model or a cloud provider.",
                        ),
                      )
                    : m(
                        msg(
                          "Dictation on this device needs iOS 26 or later, a supported device, and a supported language. Choose a connected environment above to transcribe on a server or cloud provider.",
                        ),
                      ),
              })}
        >
          <GroupedRow
            icon="iphone"
            title={m(msg("On-device transcription"))}
            subtitle={
              localSpeechAvailable ? m(msg("Ready")) : m(msg("Not available on this device"))
            }
          />
        </GroupedSection>
      ) : grantEnvironmentId === null ? null : destination.kind === "cloud" ? (
        <GroupedSection>
          <CloudVoiceStatus destination={destination} label={grantLabel} />
        </GroupedSection>
      ) : (
        <GroupedSection>
          <EnvironmentVoiceStatus
            key={grantEnvironmentId}
            environmentId={grantEnvironmentId}
            label={grantLabel}
            onOpenModels={() =>
              navigation.push("VoiceModels", { environmentId: grantEnvironmentId })
            }
          />
        </GroupedSection>
      )}

      {permission === "undetermined" || permission === "denied" ? (
        <GroupedSection
          title={m(msg("Microphone access"))}
          footer={
            permission === "undetermined"
              ? m(msg("Allow microphone access to record and to see your microphones."))
              : m(
                  msg`Turn on microphone access for ${{ product: "T3 Code" }} in Settings to use voice input.`,
                )
          }
        >
          <ActionRow
            icon="mic"
            title={
              permission === "undetermined"
                ? m(msg("Allow microphone access"))
                : m(msg("Open Settings"))
            }
            onPress={() => {
              if (permission === "undetermined") {
                void getNativeVoice()
                  .requestMicrophonePermission()
                  .then(() => setPermission(readMicPermission()));
              } else {
                t3Platform().openAppSettings();
              }
            }}
          />
        </GroupedSection>
      ) : null}

      <GroupedSection>
        <ToggleRow
          title={m(msg("Raw audio"))}
          description={m(
            msg("Attach a recording instead of transcribing it when the model supports audio."),
          )}
          value={rawAudioEnabled === true}
          disabled={!preferencesLoaded}
          onChange={(value) => void saveToggle("rawAudioEnabled", value)}
        />
      </GroupedSection>

      <GroupedSection>
        <GroupedRow
          icon="slider.horizontal.3"
          title={m(msg("Advanced"))}
          subtitle={m(msg("Models, cloud providers, and microphones"))}
          chevron
          onPress={() => navigation.push("VoiceAdvanced")}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

export function VoiceAdvancedScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { presentations, grant, grantEnvironment } = useGrantEnvironment();
  const preferences = useAtomValue(preferencesAtom);
  const [permission] = useState(readMicPermission);
  const [detectingMics, setDetectingMics] = useState(false);
  const entries = deviceMicrophoneOrder(preferences.microphones);

  const moveMicrophone = (key: string, steps: number) => {
    const current = [...deviceMicrophoneOrder(readPreferences().microphones)];
    const from = current.findIndex((entry) => microphoneEntryKey(entry) === key);
    const to = Math.min(current.length - 1, Math.max(0, from + steps));
    if (from === -1 || from === to) return;
    const [moved] = current.splice(from, 1);
    current.splice(to, 0, moved!);
    void savePreferences({ microphones: current });
  };

  const forgetMicrophone = (key: string) => {
    const next = deviceMicrophoneOrder(readPreferences().microphones).filter(
      (entry) => microphoneEntryKey(entry) !== key,
    );
    void savePreferences({ microphones: next });
  };

  const detectMicrophones = async () => {
    if (detectingMics) return;
    setDetectingMics(true);
    try {
      const voice = getNativeVoice();
      await voice.configureRecordingSession(true);
      const inputs = voice.availableInputs();
      await voice.releaseRecording();
      const current = deviceMicrophoneOrder(readPreferences().microphones);
      const updated = rememberMicrophones(current, inputs);
      if (updated !== current) {
        await savePreferences({ microphones: updated });
      }
    } catch {
      // Ignore probe failures on devices/simulators without audio hardware.
    } finally {
      setDetectingMics(false);
    }
  };

  const activeCloudDestination = grant?.destination.kind === "cloud" ? grant.destination : null;
  const grantEnvironmentId = grantEnvironment?.entry.target.environmentId ?? null;
  const grantCloudCapable =
    grantEnvironment !== undefined &&
    (grantEnvironment.serverConfig?.environment.capabilities.cloudVoiceTranscription === true ||
      activeCloudDestination?.environmentId === grantEnvironmentId);

  return (
    <SettingsPage lazy>
      {grantEnvironment !== undefined && grantEnvironmentId !== null ? (
        <EnvironmentMethodSections
          environmentId={grantEnvironmentId}
          label={grantEnvironment.entry.target.label}
          cloudCapable={grantCloudCapable}
          activeKind={grant?.destination.kind ?? null}
          activeCloud={
            activeCloudDestination?.environmentId === grantEnvironmentId
              ? activeCloudDestination
              : null
          }
          onSelectLocal={() => void saveVoiceDestination(grantEnvironmentId, m)}
          onOpenModels={() => navigation.push("VoiceModels", { environmentId: grantEnvironmentId })}
          onOpenCloud={() => navigation.push("CloudVoice", { environmentId: grantEnvironmentId })}
        />
      ) : presentations.length > 0 ? (
        <Note>
          {m(
            msg(
              "Choose an environment under Transcribe on to manage its models and cloud provider.",
            ),
          )}
        </Note>
      ) : null}

      <GroupedSection
        title={m(msg("Microphones"))}
        footer={m(
          msg(
            "Voice input uses the first connected microphone in this list. Tap a row to reorder it. A wired or Bluetooth microphone is added by name when detected or used; swipe left on a named microphone to forget it.",
          ),
        )}
      >
        {entries.map((entry, index) => {
          const key = microphoneEntryKey(entry);
          return (
            <MicrophoneOrderRow
              key={key}
              entry={entry}
              position={index + 1}
              count={entries.length}
              onMove={(steps) => moveMicrophone(key, steps)}
              onForget={isMicrophoneDevice(entry) ? () => forgetMicrophone(key) : undefined}
            />
          );
        })}
        {permission === "granted" ? (
          <ActionRow
            icon="arrow.clockwise"
            title={m(msg("Detect connected microphones"))}
            busy={detectingMics}
            onPress={() => void detectMicrophones()}
          />
        ) : null}
      </GroupedSection>
    </SettingsPage>
  );
}

function CloudModelPickerSection(props: {
  readonly models: ReadonlyArray<CloudSpeechModel>;
  readonly value: string;
  readonly current: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (model: CloudSpeechModelId) => void;
}) {
  const m = useMessages();
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const needle = query.trim().toLowerCase();
  const selected = props.models.find((model) => model.id === props.value);
  const matches = props.models.filter((model) =>
    `${model.name} ${model.id}`.toLowerCase().includes(needle),
  );
  const shown = showAll ? matches : matches.slice(0, MODEL_ROWS);
  const delisted =
    props.current !== undefined && !props.models.some((model) => model.id === props.current);

  return (
    <GroupedSection
      title={m(msg("Model"))}
      {...(delisted
        ? {
            footer: m(
              msg`${{ provider: "OpenRouter" }} no longer lists ${{ model: props.current }}. Dictation stays off until you choose another model.`,
            ),
          }
        : {})}
    >
      <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 6, paddingBottom: 6 }}>
        <TextInput
          defaultValue={query}
          placeholder={m(msg("Search transcription models"))}
          onTextChanged={(change) => setQuery(change.text)}
          layout={{ height: 40 }}
        />
      </View>
      {selected && !shown.some((model) => model.id === selected.id) ? (
        <ChoiceRow
          title={selected.name}
          description={selected.id}
          selected
          disabled={props.disabled}
          onPress={() => {}}
        />
      ) : null}
      {shown.map((model) => (
        <ChoiceRow
          key={model.id}
          title={model.name}
          description={model.id}
          selected={model.id === props.value}
          disabled={props.disabled}
          onPress={() => props.onChange(model.id)}
        />
      ))}
      {matches.length === 0 ? (
        <TextBlock lines={[m(msg("No transcription model matches."))]} />
      ) : matches.length > shown.length ? (
        <ActionRow
          icon="chevron.down"
          title={m(
            msg`${plural(
              { count: matches.length },
              {
                one: part`Show all ${{ count: matches.length }} models`,
                other: part`Show all ${{ count: matches.length }} models`,
              },
            )}`,
          )}
          onPress={() => setShowAll(true)}
        />
      ) : null}
    </GroupedSection>
  );
}

export function CloudVoiceScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId } = useRoute().params as SettingsRoutes["CloudVoice"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const grant = useAtomValue(voiceGrantAtom);
  const active =
    grant?.destination.kind === "cloud" && grant.destination.environmentId === environmentId
      ? grant.destination
      : null;

  const connection = useAtomValue(cloudVoiceConnectionAtom(environmentId));
  const keysAtom = cloudVoiceKeysAtom(environmentId);
  const keysResult = useAtomValue(keysAtom);
  const reloadKeys = useAtomRefresh(keysAtom);
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);

  const [editing, setEditing] = useState<{
    readonly provider: CloudSpeechProvider;
    readonly enable: boolean;
  } | null>(null);
  const catalogAtom = cloudVoiceModelsAtom(
    editing?.provider === "openrouter" ? environmentId : null,
  );
  const modelsResult = useAtomValue(catalogAtom);
  const reloadModels = useAtomRefresh(catalogAtom);

  const [draft, setDraft] = useState("");
  const [model, setModel] = useState("");
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const [saving, setSaving] = useState(false);

  const envLabel = presentation?.entry.target.label ?? String(environmentId);
  const serverConfig = presentation?.serverConfig ?? null;
  const sources =
    canUseReferences &&
    hasFeatureFlag(serverConfig, "secretProviders") &&
    serverConfig?.secretReferences
      ? configuredSecretSources(serverConfig.settings.secretProviders, m)
      : [];
  const [geminiAuth, setGeminiAuth] = useState<"api-key" | "vertex">("api-key");
  const [vertexProject, setVertexProject] = useState("");
  const [vertexLocation, setVertexLocation] = useState<VertexSpeechLocation>("us");
  const vertexMode = editing?.provider === "gemini" && geminiAuth === "vertex";
  const source = sources.find((candidate) => candidate.id === sourceId);
  const credential = vertexMode
    ? isValidVertexProjectId(vertexProject.trim())
      ? formatVertexSpeechCredential(vertexProject.trim(), vertexLocation)
      : undefined
    : sourceId !== null
      ? source && secretRequestReference(source, draft)
      : isApiKey(draft.trim())
        ? draft.trim()
        : undefined;
  const activeModel = active?.provider === "openrouter" ? active.model : undefined;

  const commitGrant = async (commit: () => Promise<void>) => {
    try {
      await commit();
    } catch {
      alert(
        m(msg("Could not enable cloud dictation")),
        m(msg("Check device storage and choose the provider again.")),
      );
    }
  };

  const beginEdit = (provider: CloudSpeechProvider, enable: boolean) => {
    const stored = serverConfig?.settings.cloudSpeechCredentials?.[provider];
    const ref =
      isSecretReference(stored) && sources.some((candidate) => candidate.id === stored.provider)
        ? stored
        : null;
    setSourceId(ref?.provider ?? null);
    setDraft(ref?.reference ?? "");
    setModel(provider === "openrouter" ? (activeModel ?? "") : "");
    setGeminiAuth("api-key");
    setVertexProject("");
    setVertexLocation("us");
    setEditing({ provider, enable });
  };

  const changeKey = async (
    provider: CloudSpeechProvider,
    value: SettingsSecretValue | null,
    chosen?: CloudSpeechModelId,
  ) => {
    if (!connection || !canManage || saving) return;
    const commit =
      value !== null && (editing?.enable || (chosen !== undefined && chosen !== activeModel))
        ? pendingCloudVoiceChoice(environmentId, provider, chosen)
        : null;
    setSaving(true);
    const result = await runAtomCommand(appAtomRegistry, setCloudVoiceKey, {
      prepared: connection,
      provider,
      value,
    });
    setSaving(false);
    if (result._tag === "Failure") {
      alert(
        m(msg("Could not update the API key")),
        m(msg("Check the environment connection and your settings permissions.")),
      );
      return;
    }
    if (commit) await commitGrant(commit);
    reloadKeys();
    navigation.goBack();
  };

  if (!AsyncResult.isSuccess(keysResult) || !keysResult.value || !connection) {
    return (
      <SettingsPage lazy>
        <GroupedSection>
          <ActionRow
            icon="arrow.clockwise"
            title={
              !connection
                ? m(msg("Environment not connected"))
                : keysResult._tag === "Failure"
                  ? m(msg("Could not load keys · Retry"))
                  : m(msg("Checking API keys…"))
            }
            disabled={!connection || keysResult._tag !== "Failure"}
            onPress={reloadKeys}
          />
        </GroupedSection>
      </SettingsPage>
    );
  }

  const saved = keysResult.value;
  if (editing === null) {
    return (
      <SettingsPage lazy>
        <GroupedSection
          footer={m(msg`Audio is sent through ${{ environment: envLabel }} using its API key.`)}
        >
          {CloudSpeechProvider.literals.map((provider) => {
            const label = CLOUD_SPEECH_LABELS[provider];
            const routed = provider === "openrouter";
            const key = saved[provider];
            const isActive = active?.provider === provider;
            const description =
              key === undefined
                ? m(msg("Update the environment to use this provider"))
                : isActive && routed
                  ? canManage
                    ? m(msg`${{ model: activeModel ?? "" }} · Tap to change model or key`)
                    : m(msg`${{ model: activeModel ?? "" }} · Tap to change model`)
                  : isActive && key && canManage
                    ? m(msg("Tap to manage key"))
                    : key
                      ? routed
                        ? m(msg("API key saved · choose a model to use it"))
                        : m(msg("API key saved"))
                      : canManage
                        ? m(msg("Add an API key to use this provider"))
                        : m(msg("Ask an environment administrator to add an API key"));
            return (
              <ChoiceRow
                key={provider}
                title={label}
                description={description}
                selected={isActive}
                disabled={key === undefined || (!key && !canManage) || saving}
                onPress={() => {
                  if (routed) {
                    beginEdit(provider, !isActive);
                    return;
                  }
                  if (!key) {
                    beginEdit(provider, true);
                    return;
                  }
                  if (isActive) {
                    if (canManage) beginEdit(provider, false);
                    return;
                  }
                  void confirmAlert({
                    title: m(msg`Use ${{ provider: label }} for dictation?`),
                    message: m(
                      msg`${{ disclosure: cloudSpeechDisclosure(provider, envLabel, m) }} Select This device to stop sharing.`,
                    ),
                    confirmTitle: m(msg`Use ${{ provider: label }}`),
                  }).then((confirmed) => {
                    if (confirmed) {
                      void commitGrant(pendingCloudVoiceChoice(environmentId, provider)).then(() =>
                        navigation.goBack(),
                      );
                    }
                  });
                }}
              />
            );
          })}
        </GroupedSection>
      </SettingsPage>
    );
  }

  const { provider } = editing;
  const label = CLOUD_SPEECH_LABELS[provider];
  const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
  const routed = provider === "openrouter";
  const disclosure = cloudSpeechDisclosure(provider, envLabel, m);
  const key = saved[provider];
  const isActive = active?.provider === provider;
  const catalog = AsyncResult.isSuccess(modelsResult) ? (modelsResult.value?.models ?? null) : null;
  const modelChosen = isModelId(model) && (catalog?.some((entry) => entry.id === model) ?? false);
  const modelChanged = model !== (activeModel ?? "");
  const original = serverConfig?.settings.cloudSpeechCredentials?.[provider];
  const keyChanged =
    credential !== undefined &&
    !(
      isSecretReference(credential) &&
      isSecretReference(original) &&
      original.provider === credential.provider &&
      original.reference === credential.reference
    );
  const routedReady =
    modelChosen &&
    (draft.trim() ? credential !== undefined : Boolean(key)) &&
    (!isActive || modelChanged || keyChanged);

  const submit = () => {
    if (routed) {
      if (!routedReady || !isModelId(model)) return;
      const grantChanges = !isActive || modelChanged;
      if (credential !== undefined && keyChanged) {
        void changeKey(provider, credential, model);
        return;
      }
      if (grantChanges) {
        void commitGrant(() => chooseVoiceDestination(environmentId, provider, model)).then(() =>
          navigation.goBack(),
        );
      } else {
        navigation.goBack();
      }
      return;
    }
    if (credential) void changeKey(provider, credential);
  };

  const keyFooter = vertexMode
    ? vertexProject.trim() && !credential
      ? m(
          msg(
            "Enter a Google Cloud project ID (6–30 characters: lowercase letters, digits, or hyphens; must start with a letter and end with a letter or digit).",
          ),
        )
      : m(msg`Uses gcloud Application Default Credentials on ${{ environment: envLabel }}.`)
    : draft && !credential
      ? (source?.invalidReferenceMessage ?? m(msg("Enter a valid API key.")))
      : routed
        ? key && !credential
          ? m(
              msg(
                "Uses the API key saved on this environment. The model choice applies only to this device.",
              ),
            )
          : m(msg`Anyone with dictation access to ${{ environment: envLabel }} can bill this key.`)
        : editing.enable
          ? m(msg`Anyone with dictation access to ${{ environment: envLabel }} can bill this key.`)
          : m(
              msg`Updates the ${{ company }} key on ${{ environment: envLabel }}. Your dictation destination stays the same.`,
            );

  return (
    <SettingsPage lazy>
      <Note>{disclosure}</Note>
      {routed ? (
        catalog ? (
          <CloudModelPickerSection
            models={catalog}
            value={model}
            current={activeModel}
            disabled={saving}
            onChange={setModel}
          />
        ) : (
          <GroupedSection title={m(msg("Model"))}>
            <ActionRow
              icon="arrow.clockwise"
              title={
                AsyncResult.isFailure(modelsResult)
                  ? m(msg("Could not load models · Retry"))
                  : m(msg("Loading transcription models…"))
              }
              disabled={!AsyncResult.isFailure(modelsResult)}
              onPress={reloadModels}
            />
          </GroupedSection>
        )
      ) : null}

      {canManage ? (
        <GroupedSection
          title={vertexMode ? m(msg("Vertex AI")) : m(msg("API key"))}
          footer={keyFooter}
        >
          {provider === "gemini" ? (
            <View
              layout={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 8,
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 10,
                paddingBottom: 4,
              }}
            >
              {(["api-key", "vertex"] as const).map((mode) => (
                <Pressable
                  key={mode}
                  onPress={() => setGeminiAuth(mode)}
                  layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
                  style={{
                    background: geminiAuth === mode ? theme.primary : theme.screen,
                    cornerRadius: 12,
                  }}
                >
                  <Text
                    fontSize={13}
                    color={geminiAuth === mode ? theme.primaryForeground : theme.muted}
                  >
                    {mode === "api-key" ? m(msg("API key")) : m(msg("Vertex AI"))}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {vertexMode ? (
            <>
              <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 6, paddingBottom: 6 }}>
                <TextInput
                  key="vertex-project"
                  defaultValue={vertexProject}
                  placeholder="my-gcp-project"
                  onTextChanged={(change) => setVertexProject(change.text)}
                  layout={{ height: 42 }}
                />
              </View>
              <View
                layout={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: 8,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 4,
                  paddingBottom: 10,
                }}
              >
                {VERTEX_SPEECH_LOCATIONS.map((loc) => (
                  <Pressable
                    key={loc}
                    onPress={() => setVertexLocation(loc)}
                    layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
                    style={{
                      background: vertexLocation === loc ? theme.primary : theme.screen,
                      cornerRadius: 12,
                    }}
                  >
                    <Text
                      fontSize={13}
                      color={vertexLocation === loc ? theme.primaryForeground : theme.muted}
                    >
                      {loc.toUpperCase()}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </>
          ) : (
            <>
              {sources.length > 0 ? (
                <View
                  layout={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: 8,
                    paddingLeft: 16,
                    paddingRight: 16,
                    paddingTop: 10,
                    paddingBottom: 4,
                  }}
                >
                  <Pressable
                    onPress={() => {
                      setDraft("");
                      setSourceId(null);
                    }}
                    layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
                    style={{
                      background: sourceId === null ? theme.primary : theme.screen,
                      cornerRadius: 12,
                    }}
                  >
                    <Text
                      fontSize={13}
                      color={sourceId === null ? theme.primaryForeground : theme.muted}
                    >
                      {m(msg({ context: "enter the secret value directly" })`Value`)}
                    </Text>
                  </Pressable>
                  {sources.map((candidate) => (
                    <Pressable
                      key={candidate.id}
                      onPress={() => {
                        setDraft("");
                        setSourceId(candidate.id);
                      }}
                      layout={{
                        paddingLeft: 10,
                        paddingRight: 10,
                        paddingTop: 5,
                        paddingBottom: 5,
                      }}
                      style={{
                        background: sourceId === candidate.id ? theme.primary : theme.screen,
                        cornerRadius: 12,
                      }}
                    >
                      <Text
                        fontSize={13}
                        color={sourceId === candidate.id ? theme.primaryForeground : theme.muted}
                      >
                        {candidate.label}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
              {sourceId === null ? (
                <ActionRow
                  icon="key"
                  title={
                    draft.trim().length > 0
                      ? m(msg("API key entered · Tap to edit"))
                      : key
                        ? m(msg("Replace saved API key"))
                        : m(msg("Enter API key"))
                  }
                  disabled={saving}
                  onPress={() =>
                    void promptSecret({
                      title: m(msg`${{ provider: label }} API key`),
                      message: keyFooter,
                      placeholder: m(msg("API key")),
                      confirmText: m(msg("Use key")),
                    }).then((entered) => {
                      if (entered !== undefined) setDraft(entered);
                    })
                  }
                />
              ) : (
                <View
                  layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 6, paddingBottom: 6 }}
                >
                  <TextInput
                    key={sourceId}
                    defaultValue={draft}
                    placeholder={source?.referencePlaceholder ?? m(msg("Secret reference"))}
                    onTextChanged={(change) => setDraft(change.text)}
                    layout={{ height: 42 }}
                  />
                </View>
              )}
            </>
          )}
        </GroupedSection>
      ) : null}

      {canManage || routed ? (
        <GroupedSection>
          {routed && !key && !canManage ? (
            <ActionRow
              icon="lock"
              title={m(msg`Ask an administrator to add an ${{ provider: "OpenRouter" }} key`)}
              disabled
              onPress={() => {}}
            />
          ) : (
            <ActionRow
              icon="checkmark.circle"
              title={
                routed
                  ? isActive
                    ? m(msg("Save"))
                    : m(msg("Save and enable"))
                  : editing.enable
                    ? m(msg("Save and enable"))
                    : m(msg("Save key"))
              }
              busy={saving}
              disabled={routed ? !routedReady : !credential}
              onPress={submit}
            />
          )}
          {key && canManage ? (
            <ConfirmRow
              icon="trash"
              title={m(msg("Remove key from environment"))}
              confirmTitle={m(
                msg`Remove the ${{ provider: label }} key from ${{ environment: envLabel }}?`,
              )}
              destructive
              disabled={saving}
              onConfirm={() => void changeKey(provider, null)}
            />
          ) : null}
        </GroupedSection>
      ) : null}

      <GroupedSection>
        <ActionRow
          icon="chevron.left"
          title={m(msg("Back to providers"))}
          disabled={saving}
          onPress={() => {
            setDraft("");
            setModel("");
            setEditing(null);
          }}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

export function VoiceModelsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId } = useRoute().params as SettingsRoutes["VoiceModels"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const connection = useAtomValue(voiceConnectionAtom(environmentId));
  const status = AsyncResult.getOrElse(useAtomValue(voiceStatusAtom(environmentId)), () => null);
  const modelsAtom = voiceModelsAtom(environmentId);
  const modelsResult = useAtomValue(modelsAtom);
  const refreshModels = useAtomRefresh(modelsAtom);
  const refreshStatus = useAtomRefresh(voiceStatusAtom(environmentId));
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [requested, setRequested] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const models = AsyncResult.getOrElse(modelsResult, () => null)?.models ?? [];
  const downloading = requested || models.some(isDownloading);

  // The environment reports download progress only when asked, so poll while one runs.
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(refreshModels, 1_000);
    return () => clearInterval(timer);
  }, [downloading, refreshModels]);

  const ready = connection !== null && status?.supported === true && canManage;
  const disabled = !ready || busy !== null || downloading;
  const run = async <A, E>(
    action: "download" | "cancel" | "select" | "remove",
    command: AtomCommand<
      { readonly prepared: NonNullable<typeof connection>; readonly modelId: string },
      A,
      E
    >,
    modelId: string,
  ) => {
    if (!ready || busy !== null || (downloading && action !== "cancel")) return false;
    if (action === "download") setRequested(true);
    else setBusy(`${action}:${modelId}`);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, command, {
      prepared: connection,
      modelId,
    });
    if (action === "download") setRequested(false);
    else setBusy(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure) ?? failure.message)
          : String(failure),
      );
    }
    refreshModels();
    refreshStatus();
    return result._tag === "Success";
  };

  const deleteLabel = m(msg({ context: "verb" })`Delete`);
  const remove = async (model: EnvironmentSpeechModel) => {
    if (disabled || model.state !== "installed") return false;
    const environment = presentation?.entry.target.label ?? String(environmentId);
    const confirmed = await confirmAlert({
      title: m(msg`Delete ${{ model: model.name }}?`),
      message: !readEnvironmentScope(environmentId, AuthFilesystemReadScope)
        ? m(
            msg`This removes the model from ${{ environment }}. If it’s linked, the original file stays on disk.`,
          )
        : model.linkedFrom
          ? m(
              msg`${{ environment }} will stop using ${{ path: model.linkedFrom }}. The file stays on disk.`,
            )
          : m(
              msg`${{ environment }} will free ${{ size: formatBytes(model.size) }} and need to download it again to use it.`,
            ),
      confirmTitle: deleteLabel,
      destructive: true,
    });
    if (
      !confirmed ||
      appAtomRegistry.get(voiceConnectionAtom(environmentId)) !== connection ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
    )
      return false;
    return run("remove", removeVoiceModel, model.id);
  };

  if (connection === null) {
    return (
      <SettingsPage lazy>
        <Note>
          {m(
            msg(
              "This environment is not connected, or this connection can't use its voice models.",
            ),
          )}
        </Note>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage lazy>
      {status?.supported === false ? <Note>{status.reason}</Note> : null}
      {canManage ? null : (
        <Note>{m(msg("This connection can't change this environment's settings."))}</Note>
      )}
      <GroupedSection
        {...(modelsResult._tag === "Initial"
          ? { footer: m(msg("Loading models…")) }
          : models.length === 0 && !AsyncResult.isFailure(modelsResult)
            ? { footer: m(msg("This environment has no models to list.")) }
            : {})}
      >
        {AsyncResult.isFailure(modelsResult) && models.length === 0 ? (
          <ActionRow
            icon="arrow.clockwise"
            title={m(msg("Could not load models · Retry"))}
            disabled={modelsResult.waiting}
            onPress={refreshModels}
          />
        ) : null}
        {models.map((model) => {
          const percent =
            model.state === "downloading" || model.state === "verifying"
              ? speechModelDownloadPercent(model.downloaded ?? 0, model.size)
              : null;
          const detail = [
            formatBytes(model.size),
            model.languages.length > 3
              ? m(
                  msg`${plural({ count: model.languages.length }, { one: part`${{ count: model.languages.length }} language`, other: part`${{ count: model.languages.length }} languages` })}`,
                )
              : model.languages.join(", ").toUpperCase(),
            model.recommended ? m(msg("Recommended")) : undefined,
          ]
            .filter(Boolean)
            .join(" · ");
          const row = (
            <View key={model.id}>
              <TextBlock
                title={model.active ? m(msg`${{ model: model.name }} (in use)`) : model.name}
                lines={[
                  model.description,
                  detail,
                  percent === null
                    ? undefined
                    : model.state === "verifying"
                      ? m(msg("Verifying…"))
                      : m(msg`Downloading ${{ percent }}%`),
                ]}
              />
              {model.state === "downloadable" ? (
                <ConfirmRow
                  icon="arrow.down.circle"
                  title={m(msg({ context: "verb" })`Download`)}
                  confirmTitle={m(
                    msg`Download ${{ size: formatBytes(model.size) }} and use it for transcription?`,
                  )}
                  disabled={disabled}
                  onConfirm={() => void run("download", installVoiceModel, model.id)}
                />
              ) : null}
              {isDownloading(model) ? (
                <ActionRow
                  icon="xmark.circle"
                  title={m(msg("Cancel download"))}
                  disabled={!ready || busy !== null}
                  onPress={() => void run("cancel", cancelVoiceModelDownload, model.id)}
                />
              ) : null}
              {model.state === "installed" && !model.active ? (
                <ActionRow
                  icon="checkmark.circle"
                  title={m(msg("Use this model"))}
                  busy={busy === `select:${model.id}`}
                  disabled={disabled}
                  onPress={() => void run("select", selectVoiceModel, model.id)}
                />
              ) : null}
              {model.state === "installed" && canManage ? (
                <GroupedRow
                  icon="trash"
                  title={deleteLabel}
                  tint={theme.danger}
                  disabled={disabled}
                  onPress={() => void remove(model)}
                />
              ) : null}
            </View>
          );
          if (model.state !== "installed" || disabled) return row;
          const action = { id: "delete", title: deleteLabel, systemImage: "trash" };
          return (
            <SwipeActions
              key={model.id}
              resetKey={model.id}
              background={theme.groupedCard}
              actions={[
                {
                  ...action,
                  accessibilityLabel: m(msg`Delete ${{ model: model.name }}`),
                  tone: "danger",
                },
              ]}
              onAction={() => remove(model)}
            >
              <ContextMenu
                items={[{ ...action, destructive: true }]}
                onSelect={() => void remove(model)}
              >
                {row}
              </ContextMenu>
            </SwipeActions>
          );
        })}
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}

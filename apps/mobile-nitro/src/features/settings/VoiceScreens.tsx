import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { foldSearchText } from "@t3tools/shared/path";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { THIS_DEVICE, voiceDestinationMenu } from "@t3tools/client-runtime/voice-destination-menu";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CLOUD_SPEECH_LABELS,
  CloudSpeechModelId,
  CloudSpeechProvider,
  type EnvironmentSpeechModel,
  type SpeechBenchmarkTier,
} from "@t3tools/contracts/speech";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { chooseSetupSpeechModel, speechModelDownloadPercent } from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type Msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  cancelVoiceModelDownload,
  chooseVoiceDestination,
  cloudVoiceConnectionAtom,
  type CloudVoiceDestination,
  getNativeVoice,
  installVoiceModel,
  voiceBenchmarksAtom,
  voiceConnectionAtom,
  voiceDestinationEnvironmentsAtom,
  voiceGrantAtom,
  voiceModelsAtom,
  voiceStatusAtom,
} from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../home/ThreadListRow.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, confirmAlert } from "../../ui/uikit.ts";
import {
  isMicrophoneDevice,
  type MicrophoneEntry,
  type MicrophoneKind,
  microphoneEntryKey,
  rememberMicrophones,
} from "../voice/microphonePriority.ts";
import {
  deviceMicrophoneOrder,
  useGlobalVoiceInput,
  useLocalSpeechAvailable,
} from "../voice/voiceSession.ts";
import {
  ActionRow,
  ChoiceRow,
  ConfirmRow,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  TextBlock,
  ToggleRow,
  ValueRow,
} from "./controls.tsx";
import { useSettingsEnvironmentMenu } from "./EnvironmentPicker.tsx";
import { TestMicrophoneRow, TestModelRow } from "./VoiceTests.tsx";
import {
  deviceSpeechLanguage,
  SharedDictionarySection,
  SpeechEngineSection,
  VoiceCleanupSection,
  VoiceRecognitionSection,
  VoiceTextSection,
} from "./VoiceRecognitionSections.tsx";

const isDownloading = (model: EnvironmentSpeechModel) =>
  model.state === "downloading" || model.state === "verifying";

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
    rowDescription: msg("Headsets and USB microphones"),
    icon: "cable.connector",
  },
  bluetooth: {
    label: msg("Bluetooth"),
    row: msg("Other Bluetooth"),
    rowDescription:
      Platform.OS === "android"
        ? msg("Earbuds, headsets and cars")
        : msg("AirPods, headsets and cars"),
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

/** Where dictation is transcribed: the current choice, and a menu to pick another. */
function TranscribeOnRow(props: {
  readonly selected: EnvironmentId | null;
  readonly onOpenCloud: (environmentId: EnvironmentId) => void;
}) {
  const m = useMessages();
  const localSpeechAvailable = useLocalSpeechAvailable();
  const environments = useAtomValue(voiceDestinationEnvironmentsAtom);
  const { value, items } = voiceDestinationMenu(
    {
      deviceProblem: localSpeechAvailable
        ? null
        : Platform.OS === "android"
          ? m(msg("Needs Android 12 and Google speech services"))
          : m(msg("Needs iOS 26 and a supported language")),
      deviceChecking: false,
      selected: props.selected,
      environments,
    },
    m,
  );
  const title = m(msg("Transcribe on"));
  const symbolOf = useEnvironmentSymbol();
  const choose = async (id: string) => {
    if (id === (props.selected ?? THIS_DEVICE)) return;
    const environment = environments.find(({ environmentId }) => environmentId === id);
    if (environment === undefined) return saveVoiceDestination(null, m);
    const { environmentId, label, local } = environment;
    if (!local) return props.onOpenCloud(environmentId);
    const confirmed = await confirmAlert({
      title: m(msg`Send microphone audio to ${{ environment: label }}?`),
      message: m(msg("It transcribes your recordings. You can switch back at any time.")),
      confirmTitle: m(msg("Use environment")),
    });
    if (confirmed) await saveVoiceDestination(environmentId, m);
  };
  return (
    <ValueRow
      label={title}
      value={value}
      chevron="down"
      menu={
        <MenuOverlay
          accessibilityTitle={`${title}, ${value}`}
          items={items.map(({ machine, selected, ...item }) => ({
            ...item,
            systemImage: machine === null ? "iphone" : ENVIRONMENT_MACHINE_SYMBOLS[machine],
            group: "on",
            on: selected,
          }))}
          onSelect={(id) => void choose(id)}
        />
      }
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
        ? m(msg("Choose a model to download"))
        : m(msg`Add a model on ${{ environment: props.label }}`);

  return (
    <GroupedRow
      icon="waveform"
      title={active?.model ?? m(msg("Local model"))}
      subtitleLines={1}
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
      subtitleLines={1}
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
        subtitleLines={1}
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
          subtitleLines={1}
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
        subtitleLines={1}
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
        subtitleLines={1}
        subtitle={m(msg`Add a model on ${{ environment: props.label }}`)}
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
        subtitleLines={1}
        subtitle={m(msg("Choose a model to download"))}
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
        subtitleLines={1}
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
      subtitleLines={1}
      subtitle={
        usable
          ? m(msg`Audio goes through ${{ environment: props.label }}`)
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
  /** Whether microphones are being detected, which would cut a test short. */
  readonly detecting: boolean;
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
        {props.activeKind === "environment" ? (
          <TestModelRow environmentId={props.environmentId} disabled={props.detecting} />
        ) : null}
      </GroupedSection>
      <SpeechEngineSection environmentId={props.environmentId} />
      {props.cloudCapable ? (
        <GroupedSection title={m(msg("Cloud provider"))}>
          <GroupedRow
            icon="cloud"
            title={m(msg("Cloud provider"))}
            subtitleLines={1}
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
  return { grant, grantEnvironment };
}

export function VoiceScreen() {
  const m = useMessages();
  const dictationEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.dictationEnabled);
  const rawAudioEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.rawAudioEnabled);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { grant, grantEnvironment } = useGrantEnvironment();
  const [permission, setPermission] = useState(readMicPermission);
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
        <TranscribeOnRow
          selected={destination?.environmentId ?? null}
          onOpenCloud={(environmentId) => navigation.push("CloudVoice", { environmentId })}
        />
      </GroupedSection>

      {/* This phone needs no status: the menu says when it can't transcribe. */}
      {destination === null || grantEnvironmentId === null ? null : destination.kind === "cloud" ? (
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
          {...(permission === "denied" ? { footer: m(msg("Microphone access is off.")) } : {})}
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

      <VoiceTextSection destination={destination} />

      <GroupedSection>
        <ToggleRow
          title={m(msg("Raw audio"))}
          description={m(msg("Sends the recording, not its text."))}
          value={rawAudioEnabled === true}
          disabled={!preferencesLoaded}
          onChange={(value) => void saveToggle("rawAudioEnabled", value)}
        />
      </GroupedSection>

      <GroupedSection>
        <GroupedRow
          icon="slider.horizontal.3"
          title={m(msg("Advanced"))}
          subtitleLines={1}
          subtitle={m(msg("Models and microphones"))}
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
  const { grant, grantEnvironment } = useGrantEnvironment();
  const preferences = useAtomValue(preferencesAtom);
  const [permission] = useState(readMicPermission);
  const [detectingMics, setDetectingMics] = useState(false);
  const { isBusy: testing } = useGlobalVoiceInput();
  const entries = deviceMicrophoneOrder(preferences.microphones);
  const environmentMenu = useSettingsEnvironmentMenu();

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
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Advanced")) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage lazy>
        {grantEnvironment !== undefined && grantEnvironmentId !== null ? (
          <EnvironmentMethodSections
            environmentId={grantEnvironmentId}
            label={grantEnvironment.entry.target.label}
            cloudCapable={grantCloudCapable}
            detecting={detectingMics}
            activeKind={grant?.destination.kind ?? null}
            activeCloud={
              activeCloudDestination?.environmentId === grantEnvironmentId
                ? activeCloudDestination
                : null
            }
            onSelectLocal={() => void saveVoiceDestination(grantEnvironmentId, m)}
            onOpenModels={() =>
              navigation.push("VoiceModels", { environmentId: grantEnvironmentId })
            }
            onOpenCloud={() => navigation.push("CloudVoice", { environmentId: grantEnvironmentId })}
          />
        ) : null}

        {/* A lazy page gives every child its gap, so an empty section must not be one. */}
        {grant === null ? null : <VoiceRecognitionSection destination={grant.destination} />}
        {preferences.speech.speechCleanup ? <VoiceCleanupSection /> : null}
        {environmentMenu.noServerTargets ? null : <SharedDictionarySection />}

        <GroupedSection
          title={m(msg("Microphones"))}
          footer={m(msg("Uses the first connected one. Tap one to move or forget it."))}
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
              title={m(msg("Detect microphones"))}
              busy={detectingMics}
              // Detecting turns the audio session off, which would cut a test short.
              disabled={testing}
              onPress={() => void detectMicrophones()}
            />
          ) : null}
          <TestMicrophoneRow disabled={detectingMics} />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}

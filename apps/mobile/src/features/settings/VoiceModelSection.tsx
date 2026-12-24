import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  SPEECH_UNLOAD_LABELS,
  SPEECH_UNLOAD_TIMEOUTS,
  speechHardware,
} from "@t3tools/client-runtime/speech-engine";
import {
  SPEECH_RECOMMENDATION_LABELS,
  speechModelRemovalMessage,
  speechModelSummary,
} from "@t3tools/client-runtime/speech-model-browser";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { useMessages, useGT, useLocale } from "gt-react-native";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import {
  cancelEnvironmentSpeechModelDownload,
  installEnvironmentSpeechModel,
  linkEnvironmentSpeechModels,
  removeEnvironmentSpeechModel,
  selectEnvironmentSpeechModel,
  unloadEnvironmentSpeechModel,
  updateEnvironmentSpeechAcceleration,
  updateEnvironmentSpeechModelUnloadTimeout,
} from "@t3tools/client-runtime/voice-input";
import { AuthFilesystemReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentSpeechModel,
  SpeechAcceleration,
  SpeechBenchmarkTier,
  SpeechModelUnloadTimeout,
} from "@t3tools/contracts/speech";
import {
  chooseSetupSpeechModel,
  speechModelDownloadPercent,
  type SpeechRecommendationRole,
} from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useState } from "react";
import { Platform, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Progress } from "../../components/ui/Progress";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { usePickedValues } from "../../lib/usePickedValues";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import {
  runSpeech,
  voiceConnectionAtom,
  voiceSpeechBenchmarksAtom,
  voiceSpeechModelsAtom,
  voiceSpeechStatusAtom,
} from "../voice-input/voiceDestination";

const isDownloading = (model: EnvironmentSpeechModel) =>
  model.state === "downloading" || model.state === "verifying";

export function useVoiceModels(environmentId: EnvironmentId, label: string) {
  const m = useMessages();
  const gt = useGT();
  const connection = useAtomValue(voiceConnectionAtom(environmentId));
  const statusAtom = voiceSpeechStatusAtom(environmentId);
  const modelsAtom = voiceSpeechModelsAtom(environmentId);
  const statusResult = useAtomValue(statusAtom);
  const status = AsyncResult.getOrElse(statusResult, () => null);
  const modelsResult = useAtomValue(modelsAtom);
  const refreshStatus = useAtomRefresh(statusAtom);
  const refreshModels = useAtomRefresh(modelsAtom);
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const [requested, setRequested] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const listed = AsyncResult.getOrElse(modelsResult, () => null);
  const { shown: catalog, pick } = usePickedValues<
    NonNullable<typeof listed> & { readonly active?: string }
  >(listed);
  const active = catalog?.active;
  const models = (catalog?.models ?? []).map((model) =>
    active === undefined || model.active === (model.id === active)
      ? model
      : { ...model, active: model.id === active },
  );
  const downloading = requested !== null || models.some(isDownloading);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the environment's download progress while one runs
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(refreshModels, 1_000);
    return () => clearInterval(timer);
  }, [downloading, refreshModels]);

  /** Resolves whether it worked; a failure has been shown by then. */
  const run = async (title: string, work: () => Promise<unknown>, downloadId?: string) => {
    let done = true;
    if (downloadId) setRequested(downloadId);
    else setBusy(true);
    try {
      await work();
    } catch (error) {
      done = false;
      Dialog.alert(
        title,
        error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : String(error),
      );
    }
    if (downloadId) setRequested(null);
    else setBusy(false);
    refreshModels();
    refreshStatus();
    return done;
  };
  const ready = connection !== null && status?.supported === true;
  return {
    connection,
    status,
    models,
    loading:
      modelsResult._tag === "Initial" ||
      (AsyncResult.isFailure(modelsResult) && modelsResult.waiting),
    failed: AsyncResult.isFailure(modelsResult) && !modelsResult.waiting,
    retry: refreshModels,
    canManage,
    requested,
    busy,
    downloading,
    label,
    download: (model: EnvironmentSpeechModel) => {
      if (!ready) return;
      Dialog.confirm({
        title: gt`Download ${{ model: model.name }}?`,
        message: [
          model.description,
          gt`${{ environment: label }} will download ${{ size: formatBytes(model.size) }} and use it as its transcription model.`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        confirmText: gt({ context: "verb" })`Download`,
        onConfirm: () =>
          void run(
            gt`Could not download the model`,
            () => runSpeech(installEnvironmentSpeechModel(connection, model.id)),
            model.id,
          ),
      });
    },
    select: (model: EnvironmentSpeechModel) => {
      if (!ready || model.active) return;
      void pick({ active: model.id }, () =>
        run(gt`Could not select the model`, () =>
          runSpeech(selectEnvironmentSpeechModel(connection, model.id)),
        ),
      );
    },
    remove: (model: EnvironmentSpeechModel) => {
      if (!ready) return;
      Dialog.confirm({
        title: gt`Delete ${{ model: model.name }}?`,
        message: speechModelRemovalMessage(model, { environment: label, canReadFiles }, m),
        confirmText: gt({ context: "verb" })`Delete`,
        destructive: true,
        onConfirm: () =>
          void run(gt`Could not delete the model`, () =>
            runSpeech(removeEnvironmentSpeechModel(connection, model.id)),
          ),
      });
    },
    /** Set where the environment can use model files it already has. */
    link:
      ready && canManage && canReadFiles && status.supportsModelLinking
        ? (path: string) =>
            run(gt`Could not use a model from that path`, () =>
              runSpeech(linkEnvironmentSpeechModels(connection, path)),
            )
        : null,
    cancel: (model: EnvironmentSpeechModel) => {
      if (!ready) return;
      void run(gt`Could not cancel the download`, () =>
        runSpeech(cancelEnvironmentSpeechModelDownload(connection, model.id)),
      );
    },
    refreshStatus,
    statusWaiting: statusResult.waiting,
    /** Resolves whether it was saved, like `setUnloadTimeout`. */
    setHardware: async (acceleration: SpeechAcceleration) => {
      if (!ready) return false;
      return run(gt`Could not change transcription hardware`, () =>
        runSpeech(updateEnvironmentSpeechAcceleration(connection, acceleration)),
      );
    },
    setUnloadTimeout: async (timeout: SpeechModelUnloadTimeout) => {
      if (!ready) return false;
      return run(gt`Could not change when the model unloads`, () =>
        runSpeech(updateEnvironmentSpeechModelUnloadTimeout(connection, timeout)),
      );
    },
    unload: async () => {
      if (!ready) return;
      await run(gt`Could not unload the model`, () =>
        runSpeech(unloadEnvironmentSpeechModel(connection)),
      );
    },
  };
}

export type VoiceModels = ReturnType<typeof useVoiceModels>;

function DownloadedGlyph() {
  return (
    <View className="size-6">
      <SymbolView
        name="tray.and.arrow.down"
        size={Platform.OS === "android" ? 24 : 22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <View className="absolute -right-1.5 -bottom-1 size-3.5 items-center justify-center rounded-full bg-primary ring-2 ring-grouped-card">
        <SymbolView
          name="checkmark"
          size={9}
          tintColorClassName="accent-primary-foreground"
          type="monochrome"
          weight="bold"
        />
      </View>
    </View>
  );
}

export function VoiceModelRow(props: {
  readonly model: EnvironmentSpeechModel;
  readonly voice: VoiceModels;
  readonly separated: boolean;
  /** The language to grade the model in, or null for its own first one. */
  readonly language: string | null;
  readonly recommendation?: SpeechRecommendationRole | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { model, voice, separated, recommendation } = props;
  const benchmarkTier = voice.status?.supported ? voice.status.benchmarkTier : undefined;
  const content = {
    label: model.name,
    description: speechModelSummary(model, { language: props.language, benchmarkTier, locale }, m),
    oneLine: true,
    ...(recommendation ? { detail: m(SPEECH_RECOMMENDATION_LABELS[recommendation]) } : {}),
  };
  const disabled = !voice.canManage || voice.downloading;
  if (model.state === "installed") {
    const row = (
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={`${content.label}, ${content.description}`}
        accessibilityState={{ disabled, selected: model.active }}
        disabled={disabled}
        className={cn("bg-grouped-card", separated && "border-t border-border-subtle")}
      >
        <ListRowLayout
          {...content}
          leading={<DownloadedGlyph />}
          disabled={disabled}
          accessory={
            model.active ? (
              <SymbolView
                name="checkmark"
                size={18}
                tintColorClassName="accent-primary-text"
                type="monochrome"
                weight="semibold"
              />
            ) : undefined
          }
        />
      </RowPressable>
    );
    if (disabled) return row;
    return (
      <Menu
        actions={[
          ...(model.active ? [] : [{ id: "use", title: gt`Use this model` }]),
          {
            id: "delete",
            title: gt({ context: "verb" })`Delete`,
            image: "trash",
            attributes: { destructive: true },
          },
        ]}
        onPressAction={({ nativeEvent }) =>
          nativeEvent.event === "delete" ? voice.remove(model) : voice.select(model)
        }
      >
        {row}
      </Menu>
    );
  }
  const percent =
    model.downloaded === undefined
      ? undefined
      : speechModelDownloadPercent(model.downloaded, model.size);
  if (isDownloading(model) || voice.requested === model.id)
    return (
      <View className={separated ? "border-t border-border-subtle" : ""}>
        <ListActionRow
          icon="xmark"
          label={model.name}
          oneLine
          description={
            model.state === "verifying"
              ? gt`Verifying download…`
              : gt`${{ percent: percent ?? 0 }}% downloaded · Tap to cancel`
          }
          disabled={!voice.canManage}
          onPress={() => voice.cancel(model)}
        />
        <Progress
          className="bg-grouped-card px-4 pb-3"
          percent={model.state === "verifying" ? undefined : percent}
          label={gt`${{ model: model.name }} download progress`}
        />
      </View>
    );
  return (
    <View className={separated ? "border-t border-border-subtle" : ""}>
      <ListActionRow
        {...content}
        icon="tray.and.arrow.down"
        disabled={disabled}
        onPress={() => voice.download(model)}
      />
    </View>
  );
}

/** The environment's local-model method: chosen by its mark, opens the model list. */
export function LocalModelChoice(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const voice = useVoiceModels(props.environmentId, props.label);
  const { status } = voice;
  const open = () =>
    navigation.navigate("SettingsVoiceModels", { environmentId: props.environmentId });
  if (!voice.connection || !status || !status.supported)
    return (
      <ListChoiceRow
        label={gt`Local model`}
        description={
          !voice.connection
            ? gt`Not available on this environment`
            : status?.supported === false
              ? status.reason
              : gt`Checking…`
        }
        selected={props.selected}
        disabled
        onPress={() => {}}
      />
    );

  const active = status.state === "missing-model" ? null : status;
  const pending = voice.models.find(isDownloading);
  return (
    <ListRow
      icon="waveform"
      oneLine
      label={active?.model ?? gt`Local model`}
      description={
        pending
          ? pending.state === "verifying"
            ? gt`Verifying ${{ model: pending.name }}…`
            : gt`Downloading ${{ model: pending.name }} · ${{ percent: speechModelDownloadPercent(pending.downloaded ?? 0, pending.size) }}%`
          : active
            ? gt`Local model · ${{ size: formatBytes(active.size) }}`
            : voice.canManage
              ? gt`Choose a model to download`
              : gt`Add a model on ${{ environment: props.label }}`
      }
      selected={props.selected}
      onPress={() => {
        if (!props.selected) props.onSelect();
        // Switching to an installed model needs no further step.
        if (props.selected || !active) open();
      }}
    />
  );
}

/** What the environment transcribes on, and how long its model stays in memory. */
export function SpeechEngineSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const voice = useVoiceModels(props.environmentId, props.label);
  const focused = useIsFocused();
  const { status, refreshStatus, statusWaiting } = voice;
  // A save doesn't grey the rows: they show the pick at once.
  const disabled = !voice.canManage || voice.downloading;
  const { shown: engine, pick } = usePickedValues(status?.supported ? status : null);
  const [unloading, setUnloading] = useState(false);
  const loadState = status?.supported ? status.modelLoadState : undefined;
  const tracked = status?.supported === true && status.modelLoadState !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- model memory changes on the environment while this screen is open
  useEffect(() => {
    if (!tracked || disabled || voice.busy || !focused || statusWaiting) return;
    // Wait for each request to finish: refreshing cancels a pending one.
    const timer = setTimeout(refreshStatus, 1_000);
    return () => clearTimeout(timer);
  }, [tracked, disabled, voice.busy, focused, statusWaiting, refreshStatus]);
  if (!voice.connection || engine === null) return null;
  const hardware = speechHardware(engine, m);
  return (
    <SettingsSection title={gt`Performance`}>
      <SettingsSelectRow
        label={gt`Hardware`}
        value={hardware.label}
        actions={
          disabled
            ? []
            : hardware.choices.map(({ value, label }) => ({
                id: value,
                title: label,
                state: value === engine.acceleration ? "on" : "off",
              }))
        }
        onSelect={(id) => {
          const acceleration = id as SpeechAcceleration;
          void pick({ acceleration }, () => voice.setHardware(acceleration));
        }}
      />
      <SettingsSelectRow
        label={gt`Unload model`}
        value={m(SPEECH_UNLOAD_LABELS[engine.modelUnloadTimeout])}
        actions={
          disabled
            ? []
            : SPEECH_UNLOAD_TIMEOUTS.map((timeout) => ({
                id: timeout,
                title: m(SPEECH_UNLOAD_LABELS[timeout]),
                state: timeout === engine.modelUnloadTimeout ? "on" : "off",
              }))
        }
        onSelect={(id) => {
          const modelUnloadTimeout = id as SpeechModelUnloadTimeout;
          void pick({ modelUnloadTimeout }, () => voice.setUnloadTimeout(modelUnloadTimeout));
        }}
      />
      {tracked ? (
        <ListActionRow
          label={gt`Unload now`}
          oneLine
          description={
            loadState === "busy"
              ? gt`The speech engine is busy.`
              : loadState === "unloaded"
                ? gt`No speech model is loaded.`
                : gt`Loads again when you transcribe.`
          }
          loading={unloading}
          disabled={disabled || loadState !== "loaded"}
          onPress={() => {
            setUnloading(true);
            void voice.unload().finally(() => setUnloading(false));
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

/** The device's language, which the recommended model must transcribe. */
export const deviceSpeechLanguage = () =>
  new Intl.DateTimeFormat().resolvedOptions().locale.split("-")[0]!.toLowerCase();

/** A row that only reports, styled like the pressable rows around it. */
export function VoiceStatusRow(props: Parameters<typeof ListRowLayout>[0]) {
  return (
    <View accessible className="bg-grouped-card">
      <ListRowLayout {...props} />
    </View>
  );
}

/** What the environment's local model will do now, with the one step it needs next. */
export function EnvironmentVoiceStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const voice = useVoiceModels(props.environmentId, props.label);
  const { status } = voice;
  const language = deviceSpeechLanguage();
  const openModels = () =>
    navigation.navigate("SettingsVoiceModels", { environmentId: props.environmentId });
  if (!voice.connection || !status || !status.supported)
    return (
      <VoiceStatusRow
        label={gt`Local model`}
        oneLine
        description={
          !voice.connection
            ? gt`Not available on this environment`
            : status?.supported === false
              ? status.reason
              : gt`Checking…`
        }
      />
    );
  const pending = voice.models.find(
    (model) => isDownloading(model) || voice.requested === model.id,
  );
  if (pending)
    return <VoiceModelRow model={pending} voice={voice} separated={false} language={language} />;
  // The polled list sees a model chosen elsewhere before the status is asked again.
  const active =
    voice.models.find((model) => model.active && model.state === "installed")?.name ??
    (status.state !== "missing-model" ? status.model : undefined);
  if (active !== undefined)
    return (
      <ListRow
        label={active}
        oneLine
        description={gt`Ready on ${{ environment: props.label }}`}
        onPress={openModels}
      />
    );
  if (!voice.canManage)
    return (
      <VoiceStatusRow
        label={gt`Local model`}
        oneLine
        description={gt`Add a model on ${{ environment: props.label }}`}
      />
    );
  return (
    <RecommendedModelRow
      environmentId={props.environmentId}
      voice={voice}
      selectedModelId={status.modelId}
      benchmarkTier={status.benchmarkTier}
      language={language}
      onChoose={openModels}
    />
  );
}

/** Offers the model the device language needs, so setup takes one tap. */
function RecommendedModelRow(props: {
  readonly environmentId: EnvironmentId;
  readonly voice: VoiceModels;
  readonly selectedModelId: string;
  readonly benchmarkTier: SpeechBenchmarkTier;
  readonly language: string;
  readonly onChoose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const catalog = AsyncResult.getOrElse(
    useAtomValue(voiceSpeechBenchmarksAtom(props.environmentId)),
    () => null,
  );
  const choice = catalog
    ? chooseSetupSpeechModel(catalog.models, {
        selectedModelId: props.selectedModelId,
        intent: "auto",
        preferred: [props.language],
        benchmarkTier: props.benchmarkTier,
      })
    : undefined;
  if (!choice)
    return (
      <ListRow
        label={gt`Local model`}
        oneLine
        description={gt`Choose a model to download`}
        onPress={props.onChoose}
      />
    );
  const size = formatBytes(choice.model.size);
  return (
    <ListActionRow
      icon="tray.and.arrow.down"
      label={gt`Download ${{ model: choice.model.name }}`}
      oneLine
      description={
        choice.language
          ? gt`Recommended for ${{ language: speechLanguageLabel(choice.language, locale) }} · ${{ size }}`
          : size
      }
      disabled={props.voice.busy || props.voice.downloading}
      onPress={() => props.voice.download(choice.model)}
    />
  );
}

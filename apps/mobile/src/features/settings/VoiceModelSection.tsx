import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { useMessages, T, useGT, useLocale, Var } from "gt-react-native";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import {
  cancelEnvironmentSpeechModelDownload,
  installEnvironmentSpeechModel,
  removeEnvironmentSpeechModel,
  selectEnvironmentSpeechModel,
  unloadEnvironmentSpeechModel,
} from "@t3tools/client-runtime/voice-input";
import { AuthFilesystemReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSpeechModel, SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import { chooseSetupSpeechModel, speechModelDownloadPercent } from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type ReactNode, useEffect, useState } from "react";
import { Platform, Pressable, Text as NativeText, View } from "react-native";
import { useFormattingLocale } from "../../i18n/formattingLocale";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { Progress } from "../../components/ui/Progress";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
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

  const models = AsyncResult.getOrElse(modelsResult, () => null)?.models ?? [];
  const downloading = requested !== null || models.some(isDownloading);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the environment's download progress while one runs
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(refreshModels, 1_000);
    return () => clearInterval(timer);
  }, [downloading, refreshModels]);

  const run = async (title: string, work: () => Promise<unknown>, downloadId?: string) => {
    if (downloadId) setRequested(downloadId);
    else setBusy(true);
    try {
      await work();
    } catch (error) {
      Dialog.alert(
        title,
        error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : String(error),
      );
    }
    if (downloadId) setRequested(null);
    else setBusy(false);
    refreshModels();
    refreshStatus();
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
    ready,
    requested,
    busy,
    downloading,
    label,
    download: (model: EnvironmentSpeechModel) => {
      if (!ready) return;
      Dialog.confirm({
        title: gt`Download ${{ model: model.name }}?`,
        message: gt`${{ environment: label }} will download ${{ size: formatBytes(model.size) }} and use it as its transcription model.`,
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
      void run(gt`Could not select the model`, () =>
        runSpeech(selectEnvironmentSpeechModel(connection, model.id)),
      );
    },
    remove: (model: EnvironmentSpeechModel) => {
      if (!ready) return;
      Dialog.confirm({
        title: gt`Delete ${{ model: model.name }}?`,
        // Without filesystem read the server hides linkedFrom, so a linked model looks downloaded.
        message: !canReadFiles
          ? gt`This removes the model from ${{ environment: label }}. If it’s linked, the original file stays on disk.`
          : model.linkedFrom
            ? gt`${{ environment: label }} will stop using ${{ path: model.linkedFrom }}. The file stays on disk.`
            : gt`${{ environment: label }} will free ${{ size: formatBytes(model.size) }} and need to download it again to use it.`,
        confirmText: gt({ context: "verb" })`Delete`,
        destructive: true,
        onConfirm: () =>
          void run(gt`Could not delete the model`, () =>
            runSpeech(removeEnvironmentSpeechModel(connection, model.id)),
          ),
      });
    },
    cancel: (model: EnvironmentSpeechModel) => {
      if (!ready) return;
      void run(gt`Could not cancel the download`, () =>
        runSpeech(cancelEnvironmentSpeechModelDownload(connection, model.id)),
      );
    },
    refreshStatus,
    statusWaiting: statusResult.waiting,
    unload: () => {
      if (!ready) return;
      void run(gt`Could not unload the model`, () =>
        runSpeech(unloadEnvironmentSpeechModel(connection)),
      );
    },
  };
}

export type VoiceModels = ReturnType<typeof useVoiceModels>;

function ModelStats(props: { readonly model: EnvironmentSpeechModel; readonly language: string }) {
  const { model, language } = props;
  const locale = useLocale();
  const decimal = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: 2 });
  const data = model.benchmark;
  const code = !data
    ? undefined
    : data.accuracy[language]
      ? language
      : (model.languages.find((candidate) => data.accuracy[candidate]) ?? model.languages[0]);
  const score = code ? data?.accuracy[code] : undefined;
  const parts: ReadonlyArray<readonly [string, ReactNode]> = [
    ...(code && score
      ? ([
          [
            "score",
            <T key="score">
              <Var>{speechLanguageLabel(code, locale)}</Var>{" "}
              <Text className="font-t3-medium text-foreground">
                <Var>{score.grade}</Var>
              </Text>{" "}
              (<Var>{decimal.format(score.errorPercent)}</Var>% error)
            </T>,
          ],
        ] as const)
      : []),
    ...(data && data.secondsPer30s.accelerated !== null
      ? ([
          [
            "speed",
            <>
              <Text className="font-t3-medium text-foreground">
                {decimal.format(data.secondsPer30s.accelerated)} s
              </Text>{" "}
              / 30 s
            </>,
          ],
        ] as const)
      : []),
    // A single-language model's score already names its language.
    ...(model.languages.length > 1
      ? ([
          [
            "languages",
            <>
              <SymbolView
                name="globe"
                size={13}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
                weight="regular"
              />{" "}
              {model.languages.length}
            </>,
          ],
        ] as const)
      : score
        ? []
        : ([["languages", speechLanguageLabel(model.languages[0] ?? "", locale)]] as const)),
    ["size", formatBytes(model.size)],
  ];
  return (
    <Text textRole="footnote" className="text-foreground-muted tabular-nums">
      {parts.map(([key, part], index) => (
        // Plain Text inherits the muted footnote style; AppText would reset it.
        <NativeText key={key}>
          {index > 0 ? " · " : null}
          {part}
        </NativeText>
      ))}
    </Text>
  );
}

function DownloadedGlyph(props: { readonly label: string; readonly onPress?: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={!props.onPress}
      hitSlop={12}
      onPress={props.onPress}
      className="size-6"
    >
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
    </Pressable>
  );
}

export function VoiceModelRow(props: {
  readonly model: EnvironmentSpeechModel;
  readonly voice: VoiceModels;
  readonly separated: boolean;
  /** The language whose benchmark score to show, when the model has one. */
  readonly language: string;
}) {
  const gt = useGT();
  const { model, voice, separated } = props;
  // The window is wider than this row in split layouts, so the full swipe uses the measured width.
  const [rowWidth, setRowWidth] = useState(0);
  const meta = <ModelStats model={model} language={props.language} />;
  if (model.state === "installed") {
    const disabled = !voice.canManage || !voice.ready || voice.busy || voice.downloading;
    const remove = () => voice.remove(model);
    const row = (
      <ListChoiceRow
        leading={
          <DownloadedGlyph
            label={gt`Delete ${{ model: model.name }}`}
            onPress={disabled ? undefined : remove}
          />
        }
        label={model.name}
        description={model.description}
        meta={meta}
        selected={model.active}
        separated={separated}
        disabled={disabled}
        accessibilityActions={
          disabled ? undefined : [{ name: "delete", label: gt`Delete ${{ model: model.name }}` }]
        }
        onAccessibilityAction={(event) => {
          if (!disabled && event.nativeEvent.actionName === "delete") remove();
        }}
        onPress={() => voice.select(model)}
      />
    );
    if (disabled) return row;
    return (
      <View onLayout={(event) => setRowWidth(event.nativeEvent.layout.width)}>
        <ThreadSwipeable
          backgroundColor="transparent"
          fullSwipeAction="primary"
          fullSwipeWidth={rowWidth}
          onDelete={remove}
          primaryAction={{
            accessibilityLabel: gt`Delete ${{ model: model.name }}`,
            destructive: true,
            icon: "trash",
            label: gt({ context: "verb" })`Delete`,
            onPress: remove,
          }}
          secondaryAction={null}
          threadKey={`speech-model:${model.id}`}
          threadTitle={model.name}
        >
          {() => (
            <Menu
              shouldOpenOnLongPress
              actions={[
                {
                  id: "delete",
                  title: gt({ context: "verb" })`Delete`,
                  attributes: { destructive: true },
                },
              ]}
              onPressAction={remove}
            >
              {row}
            </Menu>
          )}
        </ThreadSwipeable>
      </View>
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
          description={
            model.state === "verifying"
              ? gt`Verifying download…`
              : gt`${{ percent: percent ?? 0 }}% downloaded · Tap to cancel`
          }
          disabled={!voice.canManage || voice.busy}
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
        icon="tray.and.arrow.down"
        label={model.name}
        description={model.description}
        meta={meta}
        disabled={!voice.canManage || voice.busy || voice.downloading}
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
      label={active?.model ?? gt`Local model`}
      description={
        pending
          ? pending.state === "verifying"
            ? gt`Verifying ${{ model: pending.name }}…`
            : gt`Downloading ${{ model: pending.name }} · ${{ percent: speechModelDownloadPercent(pending.downloaded ?? 0, pending.size) }}%`
          : active
            ? gt`Local model · ${{ size: formatBytes(active.size) }}`
            : voice.canManage
              ? gt`No model installed · Choose one to download`
              : gt`No model installed · Add one using ${{ product: "T3 Code" }} on ${{ environment: props.label }}`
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

/** Frees the environment's loaded model on demand; it stays installed and reloads on next use. */
export function ModelMemorySection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const voice = useVoiceModels(props.environmentId, props.label);
  const focused = useIsFocused();
  const { status, refreshStatus, statusWaiting } = voice;
  const disabled = !voice.canManage || voice.busy || voice.downloading;
  const loadState = status?.supported ? status.modelLoadState : undefined;
  const tracked = status?.supported === true && status.modelLoadState !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- model memory changes on the environment while this screen is open
  useEffect(() => {
    if (!tracked || disabled || !focused || statusWaiting) return;
    // Wait for each request to finish: refreshing cancels a pending one.
    const timer = setTimeout(refreshStatus, 1_000);
    return () => clearTimeout(timer);
  }, [tracked, disabled, focused, statusWaiting, refreshStatus]);
  if (!voice.connection || !tracked) return null;
  return (
    <SettingsSection title={gt`Model memory`}>
      <ListActionRow
        icon="brain"
        label={gt`Unload now`}
        description={
          loadState === "busy"
            ? gt`The speech engine is busy.`
            : loadState === "unloaded"
              ? gt`No speech model is loaded.`
              : gt`The model reloads the next time you transcribe.`
        }
        loading={voice.busy}
        disabled={disabled || loadState !== "loaded"}
        onPress={voice.unload}
      />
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
        description={gt`Ready on ${{ environment: props.label }}`}
        onPress={openModels}
      />
    );
  if (!voice.canManage)
    return (
      <VoiceStatusRow
        label={gt`Local model`}
        description={gt`No model installed · Add one using ${{ product: "T3 Code" }} on ${{ environment: props.label }}`}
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
        description={gt`No model installed · Choose one to download`}
        onPress={props.onChoose}
      />
    );
  const size = formatBytes(choice.model.size);
  return (
    <ListActionRow
      icon="tray.and.arrow.down"
      label={gt`Download ${{ model: choice.model.name }}`}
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

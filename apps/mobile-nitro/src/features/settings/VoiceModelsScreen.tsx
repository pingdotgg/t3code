import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  browseSpeechModels,
  orderSpeechLanguages,
  SPEECH_MODEL_SORT_LABELS,
  SPEECH_RECOMMENDATION_LABELS,
  speechModelRemovalMessage,
  type SpeechModelSort,
  speechModelSummary,
  speechSummaryHint,
} from "@t3tools/client-runtime/speech-model-browser";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentSpeechModel } from "@t3tools/contracts/speech";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { usePickedValues } from "../../lib/usePickedValues.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/server.ts";
import {
  cancelVoiceModelDownload,
  installVoiceModel,
  linkVoiceModels,
  removeVoiceModel,
  selectVoiceModel,
  voiceBenchmarksAtom,
  voiceConnectionAtom,
  voiceModelsAtom,
  voiceStatusAtom,
} from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { deviceSpeechLanguage, MenuRow } from "./VoiceRecognitionSections.tsx";

const ALL_LANGUAGES = "all";
const SORTS = Object.keys(SPEECH_MODEL_SORT_LABELS) as SpeechModelSort[];

const isDownloading = (model: EnvironmentSpeechModel) =>
  model.state === "downloading" || model.state === "verifying";

export function VoiceModelsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const locale = useLocale();
  const { environmentId } = useRoute().params as SettingsRoutes["VoiceModels"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const environment = presentation?.entry.target.label ?? String(environmentId);
  const connection = useAtomValue(voiceConnectionAtom(environmentId));
  const status = AsyncResult.getOrElse(useAtomValue(voiceStatusAtom(environmentId)), () => null);
  const modelsAtom = voiceModelsAtom(environmentId);
  const modelsResult = useAtomValue(modelsAtom);
  const refreshModels = useAtomRefresh(modelsAtom);
  const refreshStatus = useAtomRefresh(voiceStatusAtom(environmentId));
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const benchmarks = new Map(
    (
      AsyncResult.getOrElse(useAtomValue(voiceBenchmarksAtom(environmentId)), () => null)?.models ??
      []
    ).map((model) => [model.id, model.benchmark]),
  );
  const [requested, setRequested] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [chosenLanguage, setChosenLanguage] = useState<string | null>();
  const [sort, setSort] = useState<SpeechModelSort>("recommended");
  const [downloadedOnly, setDownloadedOnly] = useState(false);
  // The input is uncontrolled: a new revision empties it.
  const [path, setPath] = useState({ text: "", revision: 0 });

  const listed = AsyncResult.getOrElse(modelsResult, () => null);
  const { shown, pick } = usePickedValues<
    NonNullable<typeof listed> & { readonly active?: string }
  >(listed);
  const picked = shown?.active;
  const catalog = (shown?.models ?? []).map((model) => {
    const benchmark = benchmarks.get(model.id);
    return {
      ...model,
      active: picked === undefined ? model.active : model.id === picked,
      ...(benchmark ? { benchmark } : {}),
    };
  });
  const downloading = requested !== null || catalog.some(isDownloading);

  // The environment reports download progress only when asked, so poll while one runs.
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(refreshModels, 1_000);
    return () => clearInterval(timer);
  }, [downloading, refreshModels]);

  const navBar = (
    <NavigationBar
      itemStyle="standard"
      title={{ text: m(msg("Transcription models")), subtitle: environment }}
      search={{ placeholder: m(msg("Search models or languages")), onChange: setQuery }}
    />
  );
  if (connection === null) {
    return (
      <View layout={{ flex: 1 }}>
        {navBar}
        <SettingsPage lazy>
          <Note>
            {m(
              msg(
                "This environment is not connected, or this connection can't use its voice models.",
              ),
            )}
          </Note>
        </SettingsPage>
      </View>
    );
  }

  const ready = status?.supported === true && canManage;
  const disabled = !ready || downloading;
  const benchmarkTier = status?.supported ? status.benchmarkTier : undefined;
  const spoken = [...new Set(catalog.flatMap((model) => model.languages))];
  const device = deviceSpeechLanguage();
  const language =
    chosenLanguage === undefined ? (spoken.includes(device) ? device : null) : chosenLanguage;
  const { models, recommendations } = browseSpeechModels(catalog, {
    search: query,
    locale,
    language,
    downloadedOnly,
    sort,
    benchmarkTier,
  });

  const run = async <Input, A, E>(
    command: AtomCommand<Input, A, E>,
    input: Input,
    failure: string,
    downloadId?: string,
  ): Promise<boolean> => {
    if (downloadId === undefined) setBusy(true);
    else setRequested(downloadId);
    const result = await runAtomCommand(appAtomRegistry, command, input);
    if (downloadId === undefined) setBusy(false);
    else setRequested(null);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      alert(
        failure,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : String(cause),
      );
    }
    refreshModels();
    refreshStatus();
    return result._tag === "Success";
  };

  const download = async (model: EnvironmentSpeechModel) => {
    const confirmed = await confirmAlert({
      title: m(msg`Download ${{ model: model.name }}?`),
      message: [
        model.description,
        m(
          msg`${{ environment }} will download ${{ size: formatBytes(model.size) }} and use it as its transcription model.`,
        ),
      ]
        .filter(Boolean)
        .join("\n\n"),
      confirmTitle: m(msg({ context: "verb" })`Download`),
    });
    if (!confirmed) return;
    await run(
      installVoiceModel,
      { prepared: connection, modelId: model.id },
      m(msg("Could not download the model")),
      model.id,
    );
  };

  const deleteLabel = m(msg({ context: "verb" })`Delete`);
  const remove = async (model: EnvironmentSpeechModel) => {
    const confirmed = await confirmAlert({
      title: m(msg`Delete ${{ model: model.name }}?`),
      message: speechModelRemovalMessage(model, { environment, canReadFiles }, m),
      confirmTitle: deleteLabel,
      destructive: true,
    });
    if (
      !confirmed ||
      appAtomRegistry.get(voiceConnectionAtom(environmentId)) !== connection ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
    )
      return;
    await run(
      removeVoiceModel,
      { prepared: connection, modelId: model.id },
      m(msg("Could not delete the model")),
    );
  };

  const modelRow = (model: EnvironmentSpeechModel) => {
    if (isDownloading(model) || requested === model.id) {
      const percent = speechModelDownloadPercent(model.downloaded ?? 0, model.size);
      return (
        <GroupedRow
          key={model.id}
          icon="xmark"
          title={model.name}
          subtitleLines={1}
          subtitle={
            model.state === "verifying"
              ? m(msg("Verifying download…"))
              : m(msg`${{ percent }}% downloaded · Tap to cancel`)
          }
          disabled={!ready}
          onPress={() =>
            void run(
              cancelVoiceModelDownload,
              { prepared: connection, modelId: model.id },
              m(msg("Could not cancel the download")),
            )
          }
        />
      );
    }
    const role = recommendations.get(model.id);
    const content = {
      title: model.name,
      subtitleLines: 1,
      subtitle: speechModelSummary(model, { language, benchmarkTier, locale }, m),
      ...(role === undefined ? {} : { detail: m(SPEECH_RECOMMENDATION_LABELS[role]) }),
      disabled,
    };
    if (model.state === "downloadable") {
      return (
        <GroupedRow
          key={model.id}
          {...content}
          icon="tray.and.arrow.down"
          onPress={() => void download(model)}
        />
      );
    }
    return (
      <View key={model.id}>
        <GroupedRow
          {...content}
          icon="waveform"
          accessory={
            model.active ? <Icon name="checkmark" size={17} color={theme.primaryText} /> : undefined
          }
        />
        {disabled ? null : (
          <MenuOverlay
            accessibilityTitle={`${content.title}, ${content.subtitle}`}
            items={[
              ...(model.active
                ? []
                : [{ id: "use", title: m(msg("Use this model")), group: "model", on: false }]),
              { id: "delete", title: deleteLabel, group: "delete", on: false },
            ]}
            onSelect={(id) => {
              if (id === "delete") void remove(model);
              else
                void pick({ active: model.id }, () =>
                  run(
                    selectVoiceModel,
                    { prepared: connection, modelId: model.id },
                    m(msg("Could not select the model")),
                  ),
                );
            }}
          />
        )}
      </View>
    );
  };

  return (
    <View layout={{ flex: 1 }}>
      {navBar}
      <SettingsPage lazy>
        {status?.supported === false ? <Note key="unsupported">{status.reason}</Note> : null}
        {catalog.length === 0 ? null : (
          <GroupedSection
            key="filters"
            {...(!canManage
              ? {
                  footer: m(
                    msg`This connection can’t change settings on ${{ label: environment }}.`,
                  ),
                }
              : benchmarkTier === undefined
                ? {}
                : { footer: m(speechSummaryHint(benchmarkTier)) })}
          >
            <MenuRow
              label={m(msg("Language"))}
              value={
                language === null ? m(msg("All languages")) : speechLanguageLabel(language, locale)
              }
              selected={language ?? ALL_LANGUAGES}
              choices={[
                { id: ALL_LANGUAGES, title: m(msg("All languages")) },
                ...orderSpeechLanguages(spoken, [device], locale).map((code) => ({
                  id: code,
                  title: speechLanguageLabel(code, locale),
                })),
              ]}
              onSelect={(id) => setChosenLanguage(id === ALL_LANGUAGES ? null : id)}
            />
            <MenuRow
              label={m(msg({ context: "noun, the order of a list" })`Sort`)}
              value={m(SPEECH_MODEL_SORT_LABELS[sort])}
              selected={sort}
              choices={SORTS.map((id) => ({ id, title: m(SPEECH_MODEL_SORT_LABELS[id]) }))}
              onSelect={(id) => setSort(id as SpeechModelSort)}
            />
            <ToggleRow
              title={m(msg("Downloaded only"))}
              value={downloadedOnly}
              onChange={setDownloadedOnly}
            />
          </GroupedSection>
        )}
        {models.length > 0 ? (
          <GroupedSection key="models">{models.map(modelRow)}</GroupedSection>
        ) : catalog.length > 0 ? (
          <Note key="empty">{m(msg("No models match"))}</Note>
        ) : AsyncResult.isFailure(modelsResult) ? (
          <GroupedSection key="failed">
            <ActionRow
              icon="arrow.clockwise"
              title={m(msg("Could not load models · Retry"))}
              disabled={modelsResult.waiting}
              onPress={refreshModels}
            />
          </GroupedSection>
        ) : (
          <Note key="empty">
            {modelsResult._tag === "Initial"
              ? m(msg("Loading models…"))
              : m(msg("This environment has no models to list."))}
          </Note>
        )}
        {ready && canReadFiles && status.supportsModelLinking === true ? (
          <GroupedSection
            key="existing"
            title={m(msg("Already downloaded elsewhere?"))}
            footer={m(msg`A model file or folder on ${{ environment }}.`)}
          >
            <FieldRow
              key={path.revision}
              placeholder={m(msg("Path to a file or folder"))}
              defaultValue={path.text}
              verbatim
              disabled={busy}
              onChange={(text) => setPath((current) => ({ ...current, text }))}
            />
            <ActionRow
              title={m(msg("Use existing"))}
              busy={busy}
              spinner
              disabled={downloading || !path.text.trim()}
              onPress={() =>
                void run(
                  linkVoiceModels,
                  { prepared: connection, path: path.text.trim() },
                  m(msg("Could not use a model from that path")),
                ).then((linked) => {
                  if (linked) setPath(({ revision }) => ({ text: "", revision: revision + 1 }));
                })
              }
            />
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}

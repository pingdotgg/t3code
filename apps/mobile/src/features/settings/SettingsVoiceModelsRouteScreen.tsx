import { LegendList } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  browseSpeechModels,
  orderSpeechLanguages,
  SPEECH_MODEL_SORT_LABELS,
  speechSummaryHint,
  type SpeechModelSort,
} from "@t3tools/client-runtime/speech-model-browser";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironments } from "../../state/environments";
import { PullRequestSearchSheet } from "../pull-requests/PullRequestSearchSheet";
import { voiceSpeechBenchmarksAtom } from "../voice-input/voiceDestination";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { deviceSpeechLanguage, useVoiceModels, VoiceModelRow } from "./VoiceModelSection";

const ALL_LANGUAGES = "all";
const SORTS = Object.keys(SPEECH_MODEL_SORT_LABELS) as SpeechModelSort[];

export function SettingsVoiceModelsRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { environments } = useEnvironments();
  const label =
    environments.find((environment) => environment.environmentId === route.params.environmentId)
      ?.label ?? gt`This environment`;
  const voice = useVoiceModels(route.params.environmentId, label);
  const benchmarks = new Map(
    (
      AsyncResult.getOrElse(
        useAtomValue(voiceSpeechBenchmarksAtom(route.params.environmentId)),
        () => null,
      )?.models ?? []
    ).map((model) => [model.id, model.benchmark]),
  );
  const [query, setQuery] = useState("");
  const [chosenLanguage, setChosenLanguage] = useState<string | null>();
  const [sort, setSort] = useState<SpeechModelSort>("recommended");
  const [downloadedOnly, setDownloadedOnly] = useState(false);
  const [path, setPath] = useState("");

  const catalog = voice.models.map((model) => {
    const benchmark = benchmarks.get(model.id);
    return benchmark ? { ...model, benchmark } : model;
  });
  const spoken = [...new Set(catalog.flatMap((model) => model.languages))];
  const device = deviceSpeechLanguage();
  const language =
    chosenLanguage === undefined ? (spoken.includes(device) ? device : null) : chosenLanguage;
  const benchmarkTier = voice.status?.supported ? voice.status.benchmarkTier : undefined;
  const { models, recommendations } = browseSpeechModels(catalog, {
    search: query,
    locale,
    language,
    downloadedOnly,
    sort,
    benchmarkTier,
  });
  const { link } = voice;

  return (
    <PullRequestSearchSheet
      title={gt`Transcription models`}
      placeholder={gt`Search models or languages`}
      closeAccessibilityLabel={gt`Close transcription models`}
      clearAccessibilityLabel={gt`Clear model search`}
      query={query}
      onQueryChange={setQuery}
    >
      {({ paddingBottom }) => (
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={models}
          keyExtractor={(model) => model.id}
          extraData={{ voice, language, recommendations, count: models.length }}
          estimatedItemSize={72}
          recycleItems
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom }}
          ListHeaderComponent={
            catalog.length === 0 ? undefined : (
              <View className="pb-6">
                <SettingsSection
                  footer={
                    !voice.canManage
                      ? gt`This connection can’t change settings on ${{ label }}.`
                      : benchmarkTier && m(speechSummaryHint(benchmarkTier))
                  }
                >
                  <SettingsSelectRow
                    label={gt`Language`}
                    value={
                      language === null ? gt`All languages` : speechLanguageLabel(language, locale)
                    }
                    actions={[
                      {
                        id: ALL_LANGUAGES,
                        title: gt`All languages`,
                        state: language === null ? "on" : "off",
                      },
                      ...orderSpeechLanguages(spoken, [device], locale).map((code) => ({
                        id: code,
                        title: speechLanguageLabel(code, locale),
                        state: code === language ? ("on" as const) : ("off" as const),
                      })),
                    ]}
                    onSelect={(id) => setChosenLanguage(id === ALL_LANGUAGES ? null : id)}
                  />
                  <SettingsSelectRow
                    label={gt({ context: "noun, the order of a list" })`Sort`}
                    value={m(SPEECH_MODEL_SORT_LABELS[sort])}
                    actions={SORTS.map((id) => ({
                      id,
                      title: m(SPEECH_MODEL_SORT_LABELS[id]),
                      state: id === sort ? "on" : "off",
                    }))}
                    onSelect={(id) => setSort(id as SpeechModelSort)}
                  />
                  <SettingsSwitchRow
                    label={gt`Downloaded only`}
                    value={downloadedOnly}
                    onValueChange={setDownloadedOnly}
                  />
                </SettingsSection>
              </View>
            )
          }
          renderItem={({ item, index }) => (
            <View
              className={cn(
                "overflow-hidden",
                index === 0 && "rounded-t-2xl",
                index === models.length - 1 && "rounded-b-2xl",
              )}
            >
              <VoiceModelRow
                model={item}
                voice={voice}
                separated={index > 0}
                language={language}
                recommendation={recommendations.get(item.id)}
              />
            </View>
          )}
          ListEmptyComponent={
            voice.loading ? (
              <AppActivityIndicator className="my-8" />
            ) : voice.failed && catalog.length === 0 ? (
              <EmptyState
                title={gt`Couldn’t load transcription models`}
                detail={gt`${{ environment: label }} didn’t return its model list.`}
                actionLabel={gt`Try again`}
                onAction={voice.retry}
                variant="plain"
              />
            ) : (
              <EmptyState
                title={catalog.length > 0 ? gt`No models match` : gt`No transcription models`}
                detail={
                  catalog.length > 0
                    ? gt`Try another name or language.`
                    : gt`${{ environment: label }} has no models to list.`
                }
                variant="plain"
              />
            )
          }
          ListFooterComponent={
            link ? (
              <View className="pt-6">
                <SettingsSection
                  title={gt`Already downloaded elsewhere?`}
                  footer={gt`A model file or folder on ${{ environment: label }}.`}
                >
                  <ListInputRow
                    accessibilityLabel={gt`Path to a model file or folder already on this environment`}
                    placeholder={gt`Path to a file or folder`}
                    value={path}
                    keyboard="verbatim"
                    returnKeyType="done"
                    disabled={voice.busy}
                    onChangeText={setPath}
                  />
                  <ListActionRow
                    icon="folder"
                    label={gt`Use existing`}
                    loading={voice.busy}
                    disabled={voice.downloading || !path.trim()}
                    onPress={() =>
                      void link(path.trim()).then((linked) => {
                        if (linked) setPath("");
                      })
                    }
                  />
                </SettingsSection>
              </View>
            ) : undefined
          }
        />
      )}
    </PullRequestSearchSheet>
  );
}

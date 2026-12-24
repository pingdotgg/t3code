import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  buildTextGeneratorRows,
  refreshTextGeneratorModels,
  textGeneratorFailure,
  textGeneratorLock,
  textGeneratorModelRows,
  textGeneratorModelsKey,
} from "@t3tools/client-runtime/text-generators";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { PullRequestSearchSheet } from "../pull-requests/PullRequestSearchSheet";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";
import { useProviderAccounts } from "./providers";
import { textGeneratorCommands, textGeneratorModels } from "./textGenerators";

/** The models a text generator's service lists, each once for all environments. */
export function SettingsTextGeneratorModelsRouteScreen({
  route,
}: StaticScreenProps<{ readonly generatorKey: string }>) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useProviderAccounts();
  const generator = buildTextGeneratorRows(environments, m).find(
    ({ key }) => key === route.params.generatorKey,
  );
  const cells = (generator?.cells ?? []).filter(
    ({ environment, id, config }) =>
      environment.online && config.enabled && textGeneratorLock(environment, id) === null,
  );
  const results = useAtomValue(
    textGeneratorModels.catalogAtom(
      JSON.stringify(
        cells.map(({ environment, id, config }) =>
          textGeneratorModelsKey(environment.environmentId, id, config),
        ),
      ),
    ),
  );
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshProblem, setRefreshProblem] = useState<string | null>(null);
  const { rows, loading, problem: listProblem } = textGeneratorModelRows(cells, results, query, m);
  const problem = refreshProblem ?? listProblem;
  const refresh = async () => {
    setRefreshing(true);
    const outcome = await refreshTextGeneratorModels(cells, textGeneratorCommands);
    setRefreshing(false);
    setRefreshProblem(textGeneratorFailure(outcome, cells.length === 1, m));
  };
  return (
    <PullRequestSearchSheet
      title={gt`Models`}
      placeholder={gt`Search models`}
      closeAccessibilityLabel={gt`Close models`}
      clearAccessibilityLabel={gt`Clear model search`}
      query={query}
      onQueryChange={setQuery}
    >
      {({ paddingBottom }) => (
        <LegendList
          renderScrollComponent={NativeScrollView}
          data={rows}
          keyExtractor={(model) => model.id}
          extraData={rows.length}
          estimatedItemSize={64}
          recycleItems
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom }}
          refreshControl={
            cells.length === 0 ? undefined : (
              <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />
            )
          }
          ListHeaderComponent={
            problem === null ? undefined : (
              <View className="pb-4">
                <SettingsSection>
                  <ProblemRow
                    title={gt`Couldn't load the models`}
                    reason={problem}
                    retry={() => void refresh()}
                  />
                </SettingsSection>
              </View>
            )
          }
          renderItem={({ item, index }) => (
            <View
              className={cn(
                "overflow-hidden bg-grouped-card",
                index === 0 ? "rounded-t-2xl" : "border-t border-border-subtle",
                index === rows.length - 1 && "rounded-b-2xl",
              )}
            >
              <MatrixListRow
                title={item.name}
                note={item.name === item.id ? null : { tone: "muted", text: item.id }}
                oneLine
                {...(item.where === null ? {} : { value: m(item.where) })}
              />
            </View>
          )}
          ListEmptyComponent={
            loading ? (
              <AppActivityIndicator className="my-8" />
            ) : cells.length === 0 ? (
              <EmptyState
                title={gt`No models`}
                detail={gt`Connect an environment that has this text generator turned on.`}
                variant="plain"
              />
            ) : problem !== null ? null : (
              <EmptyState
                title={query.trim() === "" ? gt`No models` : gt`No models match`}
                detail={query.trim() === "" ? gt`The service lists none.` : gt`Try another name.`}
                variant="plain"
              />
            )
          }
        />
      )}
    </PullRequestSearchSheet>
  );
}

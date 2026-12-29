import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import type { StaticScreenProps } from "@react-navigation/native";
import { followMatrixRow, matrixPage } from "@t3tools/client-runtime/environment-matrix";
import {
  buildTextGeneratorRows,
  refreshTextGeneratorModels,
  textGeneratorFailure,
  textGeneratorLock,
  type TextGeneratorModelRow,
  textGeneratorModelRows,
  textGeneratorModelsKey,
} from "@t3tools/client-runtime/text-generators";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useDeadlinePassed } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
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
  const [page, setPage] = useState(() => matrixPage(route.params.generatorKey));
  const { row: generator, page: shown } = followMatrixRow(
    buildTextGeneratorRows(environments, m),
    page,
  );
  if (shown !== page) setPage(shown);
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
              <ModelRow model={item} />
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

/** A model, whose ID a tap copies. */
function ModelRow({ model }: { readonly model: TextGeneratorModelRow }) {
  const gt = useGT();
  const m = useMessages();
  const { id, name, where } = model;
  // By ID, since the list reuses a row for another model.
  const [copied, setCopied] = useState<{ readonly id: string; readonly untilMs: number } | null>(
    null,
  );
  const copiedEnded = useDeadlinePassed(copied?.untilMs ?? null);
  const showsCopied = copied?.id === id && !copiedEnded;
  const copy = async () => {
    if (await tryCopyTextWithHaptic(id, { target: "model-id" })) {
      setCopied({ id, untilMs: Date.now() + 1_200 });
    } else {
      Dialog.alert(gt`Could not copy`, gt`Try again.`);
    }
  };
  return (
    <MatrixListRow
      title={name}
      note={name === id ? null : { tone: "muted", text: id }}
      oneLine
      cutMiddle
      {...(where === null ? {} : { value: m(where) })}
      // One icon takes the other's place, so nothing moves on a tap.
      trailing={
        <View className="size-11 items-center justify-center">
          <SymbolView
            name={showsCopied ? "checkmark" : "doc.on.doc"}
            size={18}
            tintColorClassName={showsCopied ? "accent-foreground" : "accent-icon-muted"}
            type="monochrome"
          />
        </View>
      }
      accessibilityLabel={showsCopied ? gt`Copied` : gt`${{ name }}, copy model ID ${{ id }}`}
      onPress={() => void copy()}
    />
  );
}

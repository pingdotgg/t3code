import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  type CustomModelMode,
  supportsCustomModels,
  withCustomModels,
} from "@t3tools/client-runtime/custom-model-editor";
import {
  classifyProviderEnvironmentAccess,
  providerEnvironmentUnavailableText,
  resolveRemoteOperateAccess,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  describeModelCapabilities,
  favoriteModelPatch,
  forgetModelPatch,
  hideAllQuestion,
  hideModelsPatch,
  type ListedModel,
  listProviderModels,
  moveShownModel,
  orderModelsPatch,
  providerModelCounts,
  providerModelsNote,
} from "@t3tools/client-runtime/provider-models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { StaticScreenProps } from "@react-navigation/native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { environmentSession } from "../../state/session";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { CustomModelSheet } from "./CustomModelSheet";
import { ProviderModelOrderList } from "./ProviderModelOrderList";
import type { SettingsTarget } from "./settings-environment-filter";
import { useProviderModels } from "./useProviderModels";

const isTarget = (environment: EnvironmentPresentation): environment is SettingsTarget =>
  environment.serverConfig !== null;

/** A provider's models: which the picker shows, their order, favorites and custom ones. */
export function SettingsProviderModelsRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}>) {
  const { environmentId, instanceId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const access =
    environment === undefined
      ? null
      : classifyProviderEnvironmentAccess({
          connectionPhase: environment.connection.phase,
          hasServerConfig: environment.serverConfig !== null,
          operateAccess: resolveRemoteOperateAccess({
            session: AsyncResult.getOrElse(session, () => null),
            isPending: session.waiting,
            hasError: session._tag === "Failure",
          }),
        });
  const usable = access?.kind === "editable" || access?.kind === "read-only";
  // Kept while the environment is away, so an open form stays and can be saved again.
  const [last, setLast] = useState<SettingsTarget | null>(null);
  if (
    usable &&
    environment !== undefined &&
    isTarget(environment) &&
    environment.serverConfig !== last?.serverConfig
  ) {
    setLast(environment);
  }
  const notice =
    environment === undefined || access === null
      ? {
          title: gt`Device unavailable`,
          description: gt`This environment is no longer saved on this device.`,
          error: null,
        }
      : access.kind === "editable" || access.kind === "read-only"
        ? null
        : providerEnvironmentUnavailableText(access, environment, m);
  if (last === null) return <ModelsNotice {...(notice ?? { title: "", description: "" })} />;
  return (
    <ProviderModels
      key={`${environmentId}:${instanceId}`}
      environment={last}
      instanceId={instanceId}
      readOnly={access?.kind === "read-only"}
      notice={notice}
    />
  );
}

interface NoticeText {
  readonly title: string;
  readonly description: string;
  readonly error?: string | null;
}

function ModelsNotice({ title, description, error }: NoticeText) {
  const gt = useGT();
  return (
    <SettingsScreen title={gt`Models`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-1 px-7 pt-4"
      >
        <Text className="text-base text-foreground">{title}</Text>
        <Text className="text-sm text-foreground-muted">{description}</Text>
        {error ? (
          <Text selectable className="text-sm text-foreground-muted">
            {error}
          </Text>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function ProviderModels(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
  readonly notice: NoticeText | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environment, instanceId, notice } = props;
  const provider = useProviderModels(environment, instanceId, props.readOnly);
  const [query, setQuery] = useState("");
  const [ordering, setOrdering] = useState(false);
  const [editing, setEditing] = useState<CustomModelMode | null>(null);
  const [held, setHeld] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  if (provider === null) {
    return (
      <ModelsNotice
        title={gt`This provider instance is no longer available on this device.`}
        description=""
      />
    );
  }
  const { description, lists, locks, providers, settings, saveInstance, write } = provider;
  const { driver } = description.row;
  const listing = listProviderModels(lists, held, query);
  const saveCustomModels = (next: typeof lists.customModels) =>
    saveInstance(withCustomModels(description.instance, next));
  const hide = (slugs: ReadonlyArray<string>, hidden: boolean) =>
    void write(hideModelsPatch(instanceId, slugs, hidden));

  return (
    <>
      {notice !== null ? (
        <ModelsNotice {...notice} />
      ) : ordering && locks.lists === null ? (
        <SettingsScreen
          title={gt`Reorder models`}
          search={null}
          confirm={{ label: gt`Done`, onPress: () => setOrdering(false) }}
        >
          <ProviderModelOrderList
            rows={listing.rows}
            onMove={(slug, to) => {
              const order = moveShownModel(listing.rows, slug, to);
              if (order !== null) void write(orderModelsPatch(instanceId, order));
            }}
          />
        </SettingsScreen>
      ) : (
        <ModelList
          query={query}
          onQuery={setQuery}
          listing={listing}
          counts={providerModelCounts(lists.models, listing, m)}
          note={providerModelsNote(locks, driver, environment.label, m)}
          canHide={locks.lists === null}
          canStar={locks.favorites === null}
          customModels={supportsCustomModels(driver) ? locks.customModels === null : null}
          onAdd={() => setEditing({ kind: "add" })}
          onEdit={(slug) => {
            const entry = lists.customModels.find((model) => model.slug === slug);
            if (entry) setEditing({ kind: "edit", entry });
          }}
          onReorder={() => {
            setQuery("");
            setHeld(new Map());
            setOrdering(true);
          }}
          onHideAll={(hidden) => {
            const slugs = listing.builtIn.map(({ slug }) => slug);
            const apply = () => {
              setHeld(new Map());
              hide(slugs, hidden);
            };
            if (!hidden) {
              apply();
              return;
            }
            void Dialog.confirm({
              ...hideAllQuestion(slugs.length, environment.label, m),
              destructive: true,
              onConfirm: apply,
            });
          }}
          onHide={({ model, hidden }) => {
            // The row stays where it is until all are switched or the page opens again.
            setHeld((current) =>
              current.has(model.slug) ? current : new Map(current).set(model.slug, hidden),
            );
            hide([model.slug], !hidden);
          }}
          onStar={({ model, group }) =>
            void write(
              favoriteModelPatch(
                settings,
                providers,
                lists.favorites,
                instanceId,
                model.slug,
                group !== "favorite",
              ),
            )
          }
        />
      )}
      {editing === null ? null : (
        <CustomModelSheet
          mode={editing}
          driver={driver}
          environmentLabel={environment.label}
          connected={notice === null}
          lock={locks.customModels}
          models={lists.models}
          customModels={lists.customModels}
          onSave={saveCustomModels}
          onRemoved={(slug) => {
            const patch = forgetModelPatch(instanceId, lists, slug);
            if (patch !== null && locks.lists === null) void write(patch);
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

type ListItem =
  | { readonly kind: "title"; readonly key: string; readonly title: string }
  | {
      readonly kind: "model";
      readonly key: string;
      readonly row: ListedModel;
      readonly first: boolean;
      readonly last: boolean;
    };

function ModelList(props: {
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly listing: ReturnType<typeof listProviderModels>;
  readonly counts: string;
  readonly note: string;
  readonly canHide: boolean;
  readonly canStar: boolean;
  /** Whether custom models can be changed, or null where the provider has none. */
  readonly customModels: boolean | null;
  readonly onAdd: () => void;
  readonly onEdit: (slug: string) => void;
  readonly onReorder: () => void;
  readonly onHideAll: (hidden: boolean) => void;
  readonly onHide: (row: ListedModel) => void;
  readonly onStar: (row: ListedModel) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { listing, canHide, canStar, customModels } = props;
  const { shown, filtering, favoriteCount, builtIn, allBuiltInHidden } = listing;
  const search = listing.filterable
    ? {
        value: props.query,
        onChangeText: props.onQuery,
        placeholder: gt`Filter models`,
        clearAccessibilityLabel: gt`Clear search`,
      }
    : undefined;
  const searchInset = useSearchToolbarInset(search);
  const titles = {
    favorite: gt`Favorites`,
    visible: favoriteCount > 0 ? gt({ context: "group of all visible models" })`All` : null,
    hidden: gt`Hidden from picker`,
  };
  const items = shown.flatMap((row, index): ListItem[] => {
    const first = shown[index - 1]?.group !== row.group;
    const title = titles[row.group];
    return [
      ...(first && title !== null ? [{ kind: "title" as const, key: row.group, title }] : []),
      {
        kind: "model",
        key: `model:${row.model.slug}`,
        row,
        first,
        last: shown[index + 1]?.group !== row.group,
      },
    ];
  });
  return (
    <SettingsScreen title={gt`Models`} {...(search === undefined ? {} : { search })}>
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingTop: 16,
          paddingBottom:
            searchInset + (Platform.OS === "ios" ? 18 : Math.max(insets.bottom, 18) + 18),
        }}
        data={items}
        extraData={{ listing, canHide, canStar, customModels }}
        estimatedItemSize={64}
        getItemType={(item) => item.kind}
        keyExtractor={(item) => item.key}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        ListHeaderComponent={
          filtering ? null : (
            <View className="px-5 pb-2">
              <SettingsSection separated title={props.counts} footer={props.note}>
                {customModels === null ? null : (
                  <ListActionRow
                    icon="plus"
                    label={gt`Add custom model`}
                    disabled={!customModels}
                    onPress={props.onAdd}
                  />
                )}
                {builtIn.length === 0 ? null : (
                  <ListActionRow
                    icon={allBuiltInHidden ? "eye" : "eye.slash"}
                    label={allBuiltInHidden ? gt`Enable all` : gt`Disable all`}
                    disabled={!canHide}
                    onPress={() => props.onHideAll(!allBuiltInHidden)}
                  />
                )}
                {listing.rows.filter(({ hidden }) => !hidden).length < 2 ? null : (
                  <ListActionRow
                    icon="line.3.horizontal"
                    label={gt`Reorder models`}
                    disabled={!canHide}
                    onPress={props.onReorder}
                  />
                )}
              </SettingsSection>
            </View>
          )
        }
        ListEmptyComponent={
          <Text className="px-7 pt-4 text-base text-foreground-muted">
            {filtering ? gt`No models match.` : gt`No models reported for this provider yet.`}
          </Text>
        }
        renderItem={({ item }) =>
          item.kind === "title" ? (
            <Text
              textRole="footnote"
              accessibilityRole="header"
              className="px-7 pb-2 pt-4 font-t3-medium text-foreground-muted"
            >
              {item.title}
            </Text>
          ) : (
            <ModelRow
              row={item.row}
              first={item.first}
              last={item.last}
              flagMissingReasoning={listing.flagMissingReasoning}
              canHide={canHide}
              canStar={canStar}
              canEdit={customModels === true}
              onEdit={props.onEdit}
              onHide={props.onHide}
              onStar={props.onStar}
            />
          )
        }
      />
    </SettingsScreen>
  );
}

function ModelRow(props: {
  readonly row: ListedModel;
  readonly first: boolean;
  readonly last: boolean;
  readonly flagMissingReasoning: boolean;
  readonly canHide: boolean;
  readonly canStar: boolean;
  readonly canEdit: boolean;
  readonly onEdit: (slug: string) => void;
  readonly onHide: (row: ListedModel) => void;
  readonly onStar: (row: ListedModel) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { row, first, last, canStar } = props;
  const { model, hidden, group } = row;
  const favorite = group === "favorite";
  const details = [
    ...(model.name === model.slug ? [] : [model.slug]),
    ...describeModelCapabilities(model, props.flagMissingReasoning, m),
    ...(model.isCustom ? [gt({ context: "badge, user-added model" })`custom`] : []),
  ].join(" · ");
  const text = (
    <View className="min-w-0 flex-1 gap-0.5 py-3">
      <Text textRole="body" className={hidden ? "text-foreground-muted" : "text-foreground"}>
        {model.name}
      </Text>
      {details === "" ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {details}
        </Text>
      )}
    </View>
  );
  return (
    <View
      className="mx-5 overflow-hidden border-continuous bg-grouped-card"
      style={{
        borderTopLeftRadius: first ? LIST_SECTION_RADIUS : 0,
        borderTopRightRadius: first ? LIST_SECTION_RADIUS : 0,
        borderBottomLeftRadius: last ? LIST_SECTION_RADIUS : 0,
        borderBottomRightRadius: last ? LIST_SECTION_RADIUS : 0,
      }}
    >
      {first ? null : (
        <View className="ml-14 bg-border-subtle" style={{ height: StyleSheet.hairlineWidth }} />
      )}
      <View className="min-h-14 flex-row items-center pr-4">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            favorite
              ? gt`Remove ${{ name: model.name }} from favorites`
              : gt`Add ${{ name: model.name }} to favorites`
          }
          accessibilityState={{ selected: favorite, disabled: !canStar }}
          disabled={!canStar}
          onPress={() => props.onStar(row)}
          className={cn(
            "w-14 items-center justify-center self-stretch active:opacity-60",
            !canStar && "opacity-45",
          )}
        >
          <SymbolView
            name={favorite ? "star.fill" : "star"}
            size={18}
            tintColorClassName={favorite ? "accent-warning-foreground" : "accent-icon-subtle"}
            type="monochrome"
          />
        </Pressable>
        {model.isCustom ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={[gt`Edit ${{ name: model.name }}`, details]
              .filter(Boolean)
              .join(", ")}
            accessibilityHint={gt`Custom models are always shown in the picker`}
            accessibilityState={{ disabled: !props.canEdit }}
            disabled={!props.canEdit}
            onPress={() => props.onEdit(model.slug)}
            className="flex-1 flex-row items-center gap-3 active:opacity-60"
          >
            {text}
            {props.canEdit ? (
              <SymbolView
                name="chevron.right"
                size={16}
                tintColorClassName="accent-chevron"
                type="monochrome"
                weight="semibold"
              />
            ) : null}
          </Pressable>
        ) : (
          <View className="flex-1 flex-row items-center gap-3">
            {text}
            <ThemedSwitch
              accessibilityLabel={gt`Show ${{ name: model.name }} in the model picker`}
              style={{ alignSelf: "center" }}
              value={!hidden}
              disabled={!props.canHide}
              onValueChange={() => props.onHide(row)}
            />
          </View>
        )}
      </View>
    </View>
  );
}

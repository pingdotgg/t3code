import { useAtomValue } from "@effect/atom-react";
import {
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
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useLayoutEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirm } from "../../ui/uikit.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { ActionRow, Note, SettingsPage, Switch, TextBlock } from "./controls.tsx";
import { customModelPageAtom, startCustomModel } from "./customModelForm.ts";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { ProviderModelOrder } from "./ProviderModelOrder.tsx";
import { useProviderModels } from "./useProviderModels.ts";

interface NoticeText {
  readonly title: string;
  readonly description: string;
  readonly error: string | null;
}

/** apps/mobile's models page: which the picker shows, their order, favorites and custom ones. */
export function ProviderModelsScreen() {
  const m = useMessages();
  const { environmentId, instanceId } = useRoute().params as SettingsRoutes["ProviderModels"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const access =
    presentation === null
      ? null
      : classifyProviderEnvironmentAccess({
          connectionPhase: presentation.connection.phase,
          hasServerConfig: presentation.serverConfig !== null,
          operateAccess: resolveRemoteOperateAccess({
            session: AsyncResult.getOrElse(session, () => null),
            isPending: session.waiting,
            hasError: session._tag === "Failure",
          }),
        });
  const usable = access?.kind === "editable" || access?.kind === "read-only";
  // Kept while the environment is away, so an open form stays and can be saved again.
  const [last, setLast] = useState<SettingsTarget | null>(null);
  const serverConfig = presentation?.serverConfig ?? null;
  if (
    usable &&
    presentation !== null &&
    serverConfig !== null &&
    serverConfig !== last?.serverConfig
  ) {
    setLast({
      environmentId,
      label: presentation.entry.target.label,
      connection: presentation.connection,
      serverConfig,
    });
  }
  const notice =
    presentation === null || access === null
      ? {
          title: m(msg("Device unavailable")),
          description: m(msg("This environment is no longer saved on this device.")),
          error: null,
        }
      : access.kind === "editable" || access.kind === "read-only"
        ? null
        : providerEnvironmentUnavailableText(
            access,
            { label: presentation.entry.target.label, connection: presentation.connection },
            m,
          );
  if (last === null) return <ModelsNotice notice={notice} />;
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

function ModelsNotice({ notice }: { readonly notice: NoticeText | null }) {
  const m = useMessages();
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: m(msg("Models")) }} />
      <SettingsPage lazy>
        {notice === null ? null : (
          <TextBlock key="notice" title={notice.title} lines={[notice.description, notice.error]} />
        )}
      </SettingsPage>
    </View>
  );
}

function ProviderModels(props: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
  readonly notice: NoticeText | null;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environment, instanceId, notice } = props;
  const provider = useProviderModels(environment, instanceId, props.readOnly);
  const [query, setQuery] = useState("");
  const [ordering, setOrdering] = useState(false);
  const [held, setHeld] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  // The custom model form is a route of its own, and saves through this page.
  const pageKey = `${environment.environmentId}:${instanceId}`;
  useLayoutEffect(() => {
    if (provider === null) {
      // Saving would bring a provider back that was deleted elsewhere.
      const open = appAtomRegistry.get(customModelPageAtom);
      if (open?.key === pageKey) {
        appAtomRegistry.set(customModelPageAtom, {
          ...open,
          lock: msg("This provider instance is no longer available on this device."),
        });
      }
      return;
    }
    const { description, lists, locks, saveInstance, write } = provider;
    appAtomRegistry.set(customModelPageAtom, {
      key: pageKey,
      connected: notice === null,
      driver: description.row.driver,
      environmentLabel: environment.label,
      lock: locks.customModels,
      models: lists.models,
      customModels: lists.customModels,
      save: (next) => saveInstance(withCustomModels(description.instance, next)),
      removed: (slug) => {
        const patch = forgetModelPatch(instanceId, lists, locks, slug);
        if (patch !== null) void write(patch);
      },
    });
  });
  useEffect(() => () => appAtomRegistry.set(customModelPageAtom, null), []);
  if (notice !== null) return <ModelsNotice notice={notice} />;
  if (provider === null) {
    return (
      <SettingsPage lazy>
        <Note>{m(msg("This provider instance is no longer available on this device."))}</Note>
      </SettingsPage>
    );
  }
  const { description, lists, locks, providers, settings, write } = provider;
  const listing = listProviderModels(lists, held, query);
  if (ordering && locks.lists === null) {
    return (
      <View layout={{ flex: 1 }}>
        <NavigationBar
          itemStyle="standard"
          title={{ text: m(msg("Reorder models")) }}
          confirm={{ label: m(msg("Done")), onPress: () => setOrdering(false) }}
        />
        <ProviderModelOrder
          rows={listing.rows}
          onMove={(slug, to) => {
            const order = moveShownModel(listing.rows, slug, to);
            if (order !== null) void write(orderModelsPatch(instanceId, order));
          }}
        />
      </View>
    );
  }
  const { shown, filtering, favoriteCount, builtIn, allBuiltInHidden } = listing;
  const customModels = supportsCustomModels(description.row.driver);
  const openForm = (mode: Parameters<typeof startCustomModel>[0]) =>
    startCustomModel(mode, (pages) => {
      for (const page of pages) navigation.push(...page);
    });
  const hide = (slugs: ReadonlyArray<string>, hidden: boolean) =>
    void write(hideModelsPatch(instanceId, slugs, hidden));
  const titles = {
    favorite: m(msg("Favorites")),
    visible: favoriteCount > 0 ? m(msg({ context: "group of all visible models" })`All`) : null,
    hidden: m(msg("Hidden from picker")),
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Models")) }}
        {...(listing.filterable
          ? {
              search: {
                placeholder: m(msg("Filter models")),
                onChange: setQuery,
                debounceMs: 120,
              },
            }
          : {})}
      />
      {/* Each row is its own block of the lazy page, as a provider can list hundreds. */}
      <SettingsPage lazy gap={0}>
        {filtering ? null : (
          <View key="actions" layout={{ paddingBottom: 8 }}>
            <GroupedSection
              separated
              title={providerModelCounts(lists.models, listing, m)}
              footer={providerModelsNote(locks, description.row.driver, environment.label, m)}
            >
              {customModels ? (
                <ActionRow
                  key="add"
                  icon="plus"
                  title={m(msg("Add custom model"))}
                  disabled={locks.customModels !== null}
                  onPress={() => openForm({ kind: "add" })}
                />
              ) : null}
              {builtIn.length === 0 ? null : (
                <ActionRow
                  key="all"
                  icon={allBuiltInHidden ? "eye" : "eye.slash"}
                  title={allBuiltInHidden ? m(msg("Enable all")) : m(msg("Disable all"))}
                  disabled={locks.lists !== null}
                  onPress={async () => {
                    const slugs = builtIn.map(({ slug }) => slug);
                    if (
                      !allBuiltInHidden &&
                      !(await confirm({
                        ...hideAllQuestion(slugs.length, environment.label, m),
                        destructive: true,
                      }))
                    ) {
                      return;
                    }
                    setHeld(new Map());
                    hide(slugs, !allBuiltInHidden);
                  }}
                />
              )}
              {listing.rows.filter(({ hidden }) => !hidden).length < 2 ? null : (
                <ActionRow
                  key="order"
                  icon="line.3.horizontal"
                  title={m(msg("Reorder models"))}
                  disabled={locks.lists !== null}
                  onPress={() => {
                    setQuery("");
                    setHeld(new Map());
                    setOrdering(true);
                  }}
                />
              )}
            </GroupedSection>
          </View>
        )}
        {shown.length > 0 ? null : (
          <Note key="empty">
            {filtering
              ? m(msg("No models match."))
              : m(msg("No models reported for this provider yet."))}
          </Note>
        )}
        {shown.map((row, index) => {
          const first = shown[index - 1]?.group !== row.group;
          const { slug } = row.model;
          return (
            <ModelRow
              key={`model:${slug}`}
              row={row}
              title={first ? titles[row.group] : null}
              first={first}
              last={shown[index + 1]?.group !== row.group}
              flagMissingReasoning={listing.flagMissingReasoning}
              canHide={locks.lists === null}
              canStar={locks.favorites === null}
              canEdit={customModels && locks.customModels === null}
              onEdit={() => {
                const entry = lists.customModels.find((model) => model.slug === slug);
                if (entry) openForm({ kind: "edit", entry });
              }}
              onHide={(hidden) => {
                // The row stays where it is until all are switched or the page opens again.
                setHeld((current) =>
                  current.has(slug) ? current : new Map(current).set(slug, row.hidden),
                );
                hide([slug], hidden);
              }}
              onStar={() =>
                void write(
                  favoriteModelPatch(
                    settings,
                    providers,
                    lists.favorites,
                    instanceId,
                    slug,
                    row.group !== "favorite",
                  ),
                )
              }
            />
          );
        })}
      </SettingsPage>
    </View>
  );
}

function ModelRow(props: {
  readonly row: ListedModel;
  readonly title: string | null;
  readonly first: boolean;
  readonly last: boolean;
  readonly flagMissingReasoning: boolean;
  readonly canHide: boolean;
  readonly canStar: boolean;
  readonly canEdit: boolean;
  readonly onEdit: () => void;
  readonly onHide: (hidden: boolean) => void;
  readonly onStar: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const { row, title, first, last, canStar, canEdit } = props;
  const { model, hidden, group } = row;
  const favorite = group === "favorite";
  const details = [
    ...(model.name === model.slug ? [] : [model.slug]),
    ...describeModelCapabilities(model, props.flagMissingReasoning, m),
    ...(model.isCustom ? [m(msg({ context: "badge, user-added model" })`custom`)] : []),
  ].join(" · ");
  const text = (
    <View layout={{ flex: 1, gap: 2, paddingTop: 10, paddingBottom: 10 }}>
      <Text
        fontSize={size("body")}
        color={hidden ? theme.muted : theme.foreground}
        numberOfLines={2}
      >
        {model.name}
      </Text>
      {details === "" ? null : (
        <Text
          fontSize={size("footnote")}
          color={theme.muted}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {details}
        </Text>
      )}
    </View>
  );
  const rowLayout = {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 56,
  } as const;
  return (
    <View>
      {title === null ? null : (
        <Text
          fontSize={size("footnote")}
          fontWeight="medium"
          color={theme.muted}
          layout={{ paddingLeft: 12, paddingTop: 16, paddingBottom: 8 }}
        >
          {title}
        </Text>
      )}
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          ...(first || last
            ? {
                cornerRadius: Platform.OS === "android" ? 28 : 24,
                maskedCorners: [
                  ...(first ? (["topLeft", "topRight"] as const) : []),
                  ...(last ? (["bottomLeft", "bottomRight"] as const) : []),
                ],
              }
            : {}),
        }}
      >
        {first ? null : (
          <View layout={{ height: 1, marginLeft: 52 }} style={{ background: theme.separator }} />
        )}
        <View layout={{ flexDirection: "row", alignItems: "center", paddingRight: 18 }}>
          <Pressable
            disabled={!canStar}
            onPress={props.onStar}
            accessibilityTitle={
              favorite
                ? m(msg`Remove ${{ name: model.name }} from favorites`)
                : m(msg`Add ${{ name: model.name }} to favorites`)
            }
            layout={{ width: 52, minHeight: 56, alignItems: "center", justifyContent: "center" }}
            style={{ opacity: canStar ? 1 : 0.45 }}
          >
            <Icon
              name={favorite ? "star.fill" : "star"}
              size={18}
              color={favorite ? theme.warningForeground : theme.iconSubtle}
            />
          </Pressable>
          {model.isCustom ? (
            <Pressable disabled={!canEdit} onPress={props.onEdit} layout={rowLayout}>
              {text}
              {canEdit ? <Icon name="chevron.right" size={16} color={theme.chevron} /> : null}
            </Pressable>
          ) : (
            <View layout={rowLayout}>
              {text}
              <Switch
                value={!hidden}
                accessibilityTitle={m(msg`Show ${{ name: model.name }} in the model picker`)}
                disabled={!props.canHide}
                onChange={(on) => props.onHide(!on)}
              />
            </View>
          )}
        </View>
      </View>
    </View>
  );
}

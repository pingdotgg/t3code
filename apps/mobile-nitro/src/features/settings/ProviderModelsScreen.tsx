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
  favoriteModelPatch,
  forgetModelPatch,
  hideAllQuestion,
  hideModelsPatch,
  listProviderModels,
  moveProviderModel,
  orderModelsPatch,
  providerModelCounts,
  providerModelsNote,
} from "@t3tools/client-runtime/provider-models";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useLayoutEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { confirm } from "../../ui/uikit.ts";
import { ActionRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { customModelPageAtom, startCustomModel } from "./customModelForm.ts";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { ProviderModelList } from "./ProviderModelList.tsx";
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
          lock: msg("This provider is no longer available on this device."),
        });
      }
      return;
    }
    const { description, lists, locks, providers, settings, saveInstance, write } = provider;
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
        const patch = forgetModelPatch(settings, providers, instanceId, lists, locks, slug);
        if (patch !== null) void write(patch, { mirrorFavorites: false });
      },
    });
  });
  useEffect(() => () => appAtomRegistry.set(customModelPageAtom, null), []);
  if (notice !== null) return <ModelsNotice notice={notice} />;
  if (provider === null) {
    return (
      <SettingsPage lazy>
        <Note>{m(msg("This provider is no longer available on this device."))}</Note>
      </SettingsPage>
    );
  }
  const { description, lists, locks, providers, settings, write } = provider;
  const listing = listProviderModels(lists, held, query);
  const { filtering, builtIn, allBuiltInHidden } = listing;
  const customModels = supportsCustomModels(description.row.driver);
  const openForm = (mode: Parameters<typeof startCustomModel>[0]) =>
    startCustomModel(mode, (pages) => {
      for (const page of pages) navigation.push(...page);
    });
  const hide = (slugs: ReadonlyArray<string>, hidden: boolean) =>
    void write(hideModelsPatch(instanceId, slugs, hidden));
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
      <ProviderModelList
        header={
          filtering ? null : (
            <View layout={{ paddingBottom: 8 }}>
              <GroupedSection
                separated
                title={providerModelCounts(lists.models, listing, m)}
                footer={providerModelsNote(
                  locks,
                  description.row.driver,
                  environment.label,
                  listing.rows,
                  m,
                )}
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
                    title={allBuiltInHidden ? m(msg("Show all")) : m(msg("Hide all"))}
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
              </GroupedSection>
            </View>
          )
        }
        empty={
          filtering
            ? m(msg("No models match."))
            : m(msg("No models reported for this provider yet."))
        }
        listing={listing}
        canHide={locks.lists === null}
        canStar={locks.favorites === null}
        canEdit={customModels && locks.customModels === null}
        onMove={(slug, to) => {
          const order = moveProviderModel(listing.rows, slug, to);
          if (order !== null) void write(orderModelsPatch(instanceId, order));
        }}
        onEdit={(slug) => {
          const entry = lists.customModels.find((model) => model.slug === slug);
          if (entry) openForm({ kind: "edit", entry });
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
    </View>
  );
}

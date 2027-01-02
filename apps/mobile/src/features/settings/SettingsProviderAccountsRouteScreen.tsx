import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  type ApiGateway,
  type GatewayCatalogModel,
  createGatewayRefreshAtom,
  gatewayCatalogRows,
  gatewayRefreshKey,
  gatewayTestPrompt,
  gatewayTestResult,
  gatewaysInScope,
} from "@t3tools/client-runtime/api-gateways";
import { newProviderEnvironments, newProviderOptions } from "@t3tools/client-runtime/new-provider";
import { useMessages, T, useGT } from "gt-react-native";
import {
  type ProviderAccountRow,
  type ProvidersEnvironment,
  providerCellKey,
  providerRowNote,
  providerRowVersion,
  providersReadOnlyNote,
} from "@t3tools/client-runtime/providers-matrix";
import { refreshProvidersOn } from "@t3tools/client-runtime/refresh-providers";
import { useNavigation } from "@react-navigation/native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentMatrix, MatrixListRow } from "./components/EnvironmentMatrix";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { AddProviderSheet } from "./AddProviderSheet";
import { TextGeneratorsSection } from "./TextGeneratorsSection";
import { ProvidersAdvancedSection } from "./ProvidersAdvancedSection";
import { UpdateAllProviders } from "./UpdateAllProviders";
import { UsageSourcesSection } from "./UsageSourcesSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useProviderAccounts } from "./providers";
import { useReasonAlert } from "./components/ProblemRow";
import { pushSettingsPage } from "./settings-navigation";

const refreshAtom = createGatewayRefreshAtom(serverEnvironment.refreshProviders);

/** Settings → Providers: every account once, with its state on each environment. */
export function SettingsProviderAccountsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { scopeConfigPending } = useSettingsEnvironmentFilter();
  const { environments, online, rows, projectSelected } = useProviderAccounts();
  const { featured, more, agents } = newProviderOptions(
    newProviderEnvironments(online, projectSelected),
  );
  const canAdd = featured.length + more.length + agents.length > 0;
  const readOnly = providersReadOnlyNote(online);
  const [adding, setAdding] = useState(false);
  const gateways = gatewaysInScope(projectSelected ? [] : online);
  const check = refreshAtom(gatewayRefreshKey(gateways));
  const result = useAtomValue(check);
  const refreshGateways = useAtomRefresh(check);
  const insets = useSafeAreaInsets();
  const showReason = useReasonAlert();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const refreshPending = useRef(false);
  const refresh = async () => {
    if (refreshPending.current || online.length === 0) return;
    refreshPending.current = true;
    setRefreshing(true);
    const problem = await refreshProvidersOn(online, refreshProviders, m);
    refreshPending.current = false;
    setRefreshing(false);
    if (problem !== null) showReason(gt`Could not refresh providers`, problem);
  };
  const open = (row: ProviderAccountRow) => {
    const [cell, ...others] = row.cells;
    if (cell !== undefined && others.length === 0) {
      pushSettingsPage(navigation, "SettingsProvider", {
        environmentId: cell.environment.environmentId,
        instanceId: cell.instance.instanceId,
      });
    } else {
      pushSettingsPage(navigation, "SettingsProviderEnvironments", { accountKeys: row.keys });
    }
  };
  return (
    <SettingsScreen
      title={gt`Providers`}
      menus={[environmentMenu]}
      refresh={
        online.length === 0
          ? undefined
          : {
              accessibilityLabel: gt`Refresh providers`,
              disabled: refreshing,
              onPress: () => void refresh(),
            }
      }
    >
      <ScreenScrollView
        refreshControl={
          <RefreshControl
            enabled={online.length > 0}
            refreshing={refreshing}
            onRefresh={() => void refresh()}
          />
        }
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {online.length === 0 ? (
          <Text className="text-foreground-muted">
            {scopeConfigPending ? (
              <T>Loading…</T>
            ) : projectSelected ? (
              gt`Select a project with a checkout on a connected environment.`
            ) : (
              <T>Select a connected environment.</T>
            )}
          </Text>
        ) : (
          <>
            {projectSelected ? null : (
              <UpdateAllProviders
                // A failure belongs to the environments it ran on.
                key={environments.map(({ environmentId }) => environmentId).join()}
                environments={online}
              />
            )}
            <EnvironmentMatrix
              rows={rows}
              environments={online}
              renderIcon={(row) => <ProviderAccountIcon row={row} />}
              aside={(row) => providerRowVersion(row, m)}
              note={(row) => providerRowNote(row, m)}
              onOpen={open}
              {...(readOnly === undefined ? {} : { footer: m(readOnly) })}
            >
              {rows.length > 0 ? null : (
                <Text textRole="body" className="px-4 py-3 text-foreground-muted">
                  {online.some(({ config }) => config === null)
                    ? gt`Loading…`
                    : gt`No providers configured.`}
                </Text>
              )}
              {canAdd ? (
                <SettingsActionRow
                  icon="plus"
                  label={gt({ context: "verb, adds a provider" })`Add provider`}
                  onPress={() => setAdding(true)}
                />
              ) : null}
            </EnvironmentMatrix>
          </>
        )}
        {gateways.length ? (
          <GatewayCatalog
            gateways={gateways}
            environments={online}
            refreshing={result.waiting}
            failed={result._tag === "Success" && result.value}
            onRefresh={refreshGateways}
          />
        ) : null}
        <UsageSourcesSection
          environments={environments}
          online={online}
          hidden={online.length === 0 || projectSelected}
        />
        <TextGeneratorsSection
          environments={environments}
          online={online}
          hidden={online.length === 0 || projectSelected}
        />
        {projectSelected ? null : <ProvidersAdvancedSection online={online} />}
      </ScreenScrollView>
      {adding ? (
        <AddProviderSheet
          environments={environments}
          // The sheet has left by now, so the new account's page can open.
          onClose={(added, environmentIds) => {
            setAdding(false);
            const [environmentId, ...others] = environmentIds;
            if (added === null || environmentId === undefined || !navigation.isFocused()) return;
            const { instanceId } = added;
            if (others.length === 0) {
              pushSettingsPage(navigation, "SettingsProvider", { environmentId, instanceId });
            } else {
              pushSettingsPage(navigation, "SettingsProviderEnvironments", {
                accountKeys: environmentIds.map((id) => providerCellKey(id, instanceId)),
              });
            }
          }}
        />
      ) : null}
    </SettingsScreen>
  );
}

function GatewayCatalog(props: {
  readonly gateways: ReadonlyArray<ApiGateway>;
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly refreshing: boolean;
  readonly failed: boolean;
  readonly onRefresh: () => void;
}) {
  const navigation = useNavigation();
  const m = useMessages();
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(20);
  const [testing, setTesting] = useState<string | null>(null);
  const running = useRef(false);
  const test = useAtomCommand(serverEnvironment.testApiGateway, { reportFailure: false });
  const catalog = gatewayCatalogRows(
    props.gateways,
    props.environments,
    query,
    limit,
    useFormattingLocale(),
    m,
  );
  const testLabel = gt`Test model`;
  const searchLabel = gt`Search models or gateways`;
  const run = async (gateway: ApiGateway, model: string) => {
    if (running.current) return;
    running.current = true;
    setTesting(model);
    const result = await test({
      environmentId: gateway.environmentId,
      input: { instanceId: gateway.instanceId, model },
    });
    running.current = false;
    setTesting(null);
    if (navigation.isFocused()) Dialog.alert(testLabel, gatewayTestResult(result, m));
  };
  const choose = ({ id, choices }: GatewayCatalogModel) => {
    if (running.current) return;
    const confirm = (gateway: ApiGateway) =>
      void Dialog.confirm({
        title: testLabel,
        message: gatewayTestPrompt(gateway, id, m),
        confirmText: testLabel,
        onConfirm: () => void run(gateway, id),
      });
    if (choices.length === 1) return confirm(choices[0]!.gateway);
    void Dialog.choose(
      testLabel,
      choices.map(({ title, gateway }) => ({
        text: title,
        onPress: () => confirm(gateway),
      })),
    );
  };
  return (
    <SettingsSection title={gt`API gateways`} separated>
      {catalog.canRefresh ? (
        <SettingsActionRow
          icon="arrow.clockwise"
          label={props.refreshing ? gt`Refreshing…` : gt`Refresh`}
          loading={props.refreshing}
          problem={props.failed && !props.refreshing ? gt`Could not refresh providers` : undefined}
          onPress={props.onRefresh}
        />
      ) : null}
      {catalog.showSearch ? (
        <ListInputRow
          accessibilityLabel={searchLabel}
          placeholder={searchLabel}
          value={query}
          keyboard="verbatim"
          onChangeText={(text) => {
            setQuery(text);
            setLimit(20);
          }}
        />
      ) : null}
      {catalog.notices.map(({ gateway: { environmentId, instanceId }, title, note }) => (
        <MatrixListRow
          key={providerCellKey(environmentId, instanceId)}
          title={title}
          note={note}
          chevron
          onPress={() =>
            pushSettingsPage(navigation, "SettingsProvider", { environmentId, instanceId })
          }
        />
      ))}
      {!catalog.models.length && !catalog.notices.length ? (
        <MatrixListRow dimmed title={gt`No models found`} />
      ) : null}
      {catalog.models.map((model) => (
        <MatrixListRow
          key={`model:${model.id}`}
          title={model.title}
          note={{ tone: "muted", text: model.note }}
          {...(model.choices.length
            ? {
                action: testing === model.id ? gt`Checking…` : testLabel,
                disabled: testing !== null,
                onPress: () => choose(model),
              }
            : {})}
        />
      ))}
      {catalog.more ? (
        <SettingsActionRow label={gt`Show more`} onPress={() => setLimit(limit + 50)} />
      ) : null}
    </SettingsSection>
  );
}

/** An account's provider logo, with a dot in its accent color. */
function ProviderAccountIcon({ row }: { readonly row: ProviderAccountRow }) {
  return (
    <View>
      <ProviderIcon provider={row.driver} iconUrl={row.iconUrl} size={22} />
      {row.accentColor === undefined ? null : (
        <View
          className="absolute -right-1 -bottom-1 size-2.5 rounded-full"
          style={{ backgroundColor: row.accentColor }}
        />
      )}
    </View>
  );
}

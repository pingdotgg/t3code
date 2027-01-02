import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { cloudEnvironmentDiscoveryState } from "@t3tools/client-runtime/cloud-environment-presentation";
import { groupEnvironments } from "@t3tools/client-runtime/environment-page";
import { pullRequestRoutingSummary } from "@t3tools/client-runtime/pull-request-routing-options";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { environmentCatalog } from "../../connection/catalog";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { useConnectionController } from "../connection/useConnectionController";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "../home/thread-swipe-actions";
import {
  SHOWCASE_AVAILABLE_CLOUD_ENVIRONMENTS,
  SHOWCASE_CONNECTED_CLOUD_ENVIRONMENTS,
} from "../showcase/showcaseEnvironmentRows";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AvailableEnvironmentRow, EnvironmentListRow, useOpenSwipe } from "./EnvironmentListRows";
import { refreshServerUpdates, UpdateAllServersSection } from "./UpdateAllServersSection";

const SHOWCASE_ENABLED = process.env.EXPO_PUBLIC_SHOWCASE === "1";

/** Every saved machine once, pinned ones first, then what the account has besides. */
export function SettingsEnvironmentsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { connectedEnvironments } = useRemoteConnections();
  const controller = useConnectionController();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const permissions = useAtomValue(environmentCatalog.pullRequestRoutingPermissionsValueAtom);
  const relaySession = useAtomValue(managedRelaySessionAtom);
  const headerIconColor = useUniwindTheme()["--color-icon"];
  const signedIn = SHOWCASE_ENABLED || relaySession !== null;
  const environments = SHOWCASE_ENABLED
    ? [
        ...connectedEnvironments.filter((environment) => !environment.isRelayManaged),
        ...SHOWCASE_CONNECTED_CLOUD_ENVIRONMENTS,
      ]
    : connectedEnvironments;
  const available = SHOWCASE_ENABLED
    ? SHOWCASE_AVAILABLE_CLOUD_ENVIRONMENTS
    : signedIn
      ? controller.availableRelayEnvironments
      : [];
  const { pinned, others } = groupEnvironments(environments, ({ isPinned }) => isPinned);

  const [refreshing, setRefreshing] = useState(false);
  const refreshPendingRef = useRef(false);
  const refresh = async () => {
    if (refreshPendingRef.current) return;
    refreshPendingRef.current = true;
    setRefreshing(true);
    await Promise.all([
      refreshServerUpdates(),
      relaySession ? controller.refreshRelayEnvironments() : null,
    ]);
    refreshPendingRef.current = false;
    setRefreshing(false);
  };
  const openSwipe = useOpenSwipe();
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScrollBeginDrag: openSwipe.close,
  });
  const add = () => navigation.navigate("SettingsEnvironmentNew");
  const row = (environment: ConnectedEnvironmentSummary) => (
    <EnvironmentListRow
      key={environment.environmentId}
      environment={environment}
      swipe={openSwipe.handlers}
      onOpen={() =>
        navigation.navigate("SettingsEnvironmentDetail", {
          environmentId: environment.environmentId,
        })
      }
    />
  );

  const { relayDiscovery } = controller;
  const accountState = cloudEnvironmentDiscoveryState({
    hasRows: available.length > 0,
    refreshing: signedIn && relayDiscovery.isRefreshing,
    // A list that loaded before the connection dropped still stands.
    offline: signedIn && relayDiscovery.isOffline && !relayDiscovery.isListed,
    hasError: signedIn && relayDiscovery.error !== null,
  });
  const listError =
    accountState === "offline"
      ? gt`You appear to be offline.`
      : signedIn && !relayDiscovery.isRefreshing
        ? relayDiscovery.error
        : null;
  const showListError = () => {
    if (listError === null) return;
    const traceId = relayDiscovery.errorTraceId;
    Dialog.alert(gt`Could not load ${{ product: "T3 Connect" }} environments`, listError, [
      { text: gt`Close`, style: "cancel" },
      { text: gt`Try again`, onPress: () => void controller.refreshRelayEnvironments() },
      ...(traceId === null
        ? []
        : [
            {
              text: gt`Copy trace ID`,
              onPress: () => copyTextWithHaptic(traceId, { target: "connection-trace-id" }),
            },
          ]),
    ]);
  };

  return (
    <SettingsScreen
      title={gt`Environments`}
      actions={[
        {
          accessibilityLabel: gt`Add environment`,
          icon: "plus",
          tintColor: headerIconColor,
          onPress: add,
        },
      ]}
    >
      <SwipeableScrollGateProvider enabled={swipeEnabled}>
        <ScrollView
          alwaysBounceVertical
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerClassName="gap-6 px-5 pt-4"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
          {...scrollGateHandlers}
          refreshControl={
            relaySession || environments.length > 0 ? (
              <RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />
            ) : undefined
          }
        >
          {environments.length === 0 && accountState === "empty" ? (
            <NoEnvironments onAdd={add} />
          ) : null}
          <UpdateAllServersSection />
          {pinned.length === 0 ? null : (
            <SettingsSection
              separated
              title={gt({ context: "section heading for pinned environments" })`Pinned`}
            >
              {pinned.map(row)}
            </SettingsSection>
          )}
          {others.length === 0 ? null : (
            <SettingsSection separated title={gt`On this device`}>
              {others.map(row)}
            </SettingsSection>
          )}
          {accountState === "empty" ? null : (
            <SettingsSection separated title={gt`On your ${{ product: "T3 Connect" }} account`}>
              {available.map((entry) => (
                <AvailableEnvironmentRow
                  key={entry.environment.environmentId}
                  entry={entry}
                  onAdd={() => controller.connectRelayEnvironment(entry.environment)}
                />
              ))}
              {accountState === "loading" ? (
                <ListActionRow label={gt`Looking for machines…`} loading onPress={() => {}} />
              ) : null}
              {listError === null ? null : (
                <ListRow
                  label={gt`Could not load this list`}
                  tone="danger"
                  oneLine
                  onPress={showListError}
                />
              )}
            </SettingsSection>
          )}
          {catalog.entries.size < 2 ? null : (
            <SettingsSection
              title={gt({ context: "section of settings for every machine" })`All environments`}
            >
              <ListRow
                icon={PullRequestGlyph.pullRequest}
                label={gt`Pull request routing`}
                detail={pullRequestRoutingSummary(catalog.entries.values(), permissions, m)}
                oneLine
                onPress={() => navigation.navigate("SettingsPullRequestRouting")}
              />
            </SettingsSection>
          )}
        </ScrollView>
      </SwipeableScrollGateProvider>
    </SettingsScreen>
  );
}

function NoEnvironments(props: { readonly onAdd: () => void }) {
  const gt = useGT();
  return (
    <View className="items-center gap-2 pt-16">
      <View className="mb-1 size-[72px] items-center justify-center rounded-[18px] border-continuous bg-grouped-card">
        <SymbolView
          name="server.rack"
          size={34}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </View>
      <Text className="text-xl font-t3-bold text-foreground">{gt`No machines yet`}</Text>
      <Text className="mb-2 text-center text-base text-foreground-muted">
        {gt`Add the computer where your agents run.`}
      </Text>
      <View className="self-center">
        <Button label={gt`Add environment`} tone="contrast" onPress={props.onAdd} />
      </View>
    </View>
  );
}

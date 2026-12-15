import { msg, T, useGT, useMessages } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  runMobileServerUpdateAll,
  type MobileServerUpdateEntry,
} from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useRef, useState } from "react";
import { View } from "react-native";
import * as Dialog from "../../components/ui/Dialog";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";

import { SettingsScreen } from "./components/SettingsScreen";
import { CloudEnvironmentRows } from "../connection/CloudEnvironmentRows";
import { LocalEnvironmentList } from "../connection/LocalEnvironmentList";
import { PullRequestRoutingSettings } from "../connection/PullRequestRoutingSettings";
import { splitEnvironmentSections } from "../connection/environmentSections";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import {
  describeOutdatedServer,
  serverEnvironment,
  updateOutdatedServer,
} from "../../state/server";
import { environmentSession } from "../../state/session";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { canMaintainEnvironment, findEnvironmentUpdate } from "./environment-maintenance";
import {
  applyShowcaseLocalEnvironmentDisplayUrls,
  resolveShowcaseEnvironmentUpdateDisplayUrl,
  SHOWCASE_AVAILABLE_CLOUD_ENVIRONMENTS,
  SHOWCASE_CONNECTED_CLOUD_ENVIRONMENTS,
} from "../showcase/showcaseEnvironmentRows";

const SHOWCASE_ENABLED = process.env.EXPO_PUBLIC_SHOWCASE === "1";

export function SettingsEnvironmentsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const {
    connectedEnvironments,
    onReconnectEnvironment,
    onRemoveEnvironmentPress,
    onSetEnvironmentEnabled,
    onSetEnvironmentPinned,
    onUpdateEnvironment,
  } = useRemoteConnections();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentSections = splitEnvironmentSections({
    connectedEnvironments,
    cloudEnvironments: null,
  });
  const localEnvironments = SHOWCASE_ENABLED
    ? applyShowcaseLocalEnvironmentDisplayUrls(environmentSections.localEnvironments)
    : environmentSections.localEnvironments;
  const connectedCloudEnvironments = SHOWCASE_ENABLED
    ? SHOWCASE_CONNECTED_CLOUD_ENVIRONMENTS
    : environmentSections.connectedCloudEnvironments;
  const pinnedEnvironments = [
    ...localEnvironments.filter((environment) => environment.isPinned),
    ...connectedCloudEnvironments.filter((environment) => environment.isPinned),
  ];
  const unpinnedLocalEnvironments = localEnvironments.filter(
    (environment) => !environment.isPinned,
  );
  const unpinnedCloudEnvironments = connectedCloudEnvironments.filter(
    (environment) => !environment.isPinned,
  );
  const headerIconColor = useUniwindTheme()["--color-icon"];
  const relaySession = useAtomValue(managedRelaySessionAtom);
  const refreshRelayEnvironments = useAtomCommand(
    relayEnvironmentDiscovery.refresh,
    "relay environment refresh",
  );
  const describeOutdated = useAtomCommand(describeOutdatedServer, { reportFailure: false });
  const updateServer = useAtomCommand(serverEnvironment.updateServer, { reportFailure: false });
  const updateOutdated = useAtomCommand(updateOutdatedServer, { reportFailure: false });
  const [isRefreshingCloud, setIsRefreshingCloud] = useState(false);
  const cloudRefreshPendingRef = useRef(false);
  const [isUpdatingAll, setIsUpdatingAll] = useState(false);
  const updateAllPendingRef = useRef(false);
  const hasConnectedEnvironment = connectedEnvironments.some(
    (entry) =>
      entry.isEnabled &&
      (entry.connectionState === "connected" || entry.connectionState === "unsupported"),
  );
  async function refreshCloudEnvironments() {
    if (!relaySession || cloudRefreshPendingRef.current) return;
    cloudRefreshPendingRef.current = true;
    setIsRefreshingCloud(true);
    await refreshRelayEnvironments();
    cloudRefreshPendingRef.current = false;
    setIsRefreshingCloud(false);
  }

  function handleUpdateAll() {
    if (updateAllPendingRef.current) return;
    updateAllPendingRef.current = true;
    setIsUpdatingAll(true);
    const controller = new AbortController();
    const entries: MobileServerUpdateEntry[] = connectedEnvironments.map((entry) => {
      const presentation = appAtomRegistry.get(
        environmentPresentations.presentationAtom(entry.environmentId),
      );
      const outdated = presentation?.entry.serverUpdateRequired === true;
      const connected = entry.connectionState === "connected";
      const sessionResult = appAtomRegistry.get(
        environmentSession.sessionStateAtom(entry.environmentId),
      );
      const session = appAtomRegistry.get(
        environmentSession.sessionStateValueAtom(entry.environmentId),
      );
      return {
        environmentId: entry.environmentId,
        label: entry.environmentLabel,
        enabled: entry.isEnabled,
        connected,
        outdated,
        canMaintain:
          !AsyncResult.isFailure(sessionResult) && canMaintainEnvironment(session, connected),
        serverConfig: appAtomRegistry.get(serverEnvironment.configValueAtom(entry.environmentId)),
        updateStatus: appAtomRegistry.get(serverEnvironment.updateStateAtom(entry.environmentId))
          .status,
      };
    });
    void runMobileServerUpdateAll({
      entries,
      resolve: m,
      describeOutdated: async (environmentId) => {
        const described = await describeOutdated(environmentId);
        return AsyncResult.isSuccess(described) ? described.value.serverVersion : null;
      },
      findUpdateForVersion: (sampleVersion) =>
        findEnvironmentUpdate(sampleVersion, controller.signal),
      confirm: (title, message, confirmTitle) =>
        new Promise<boolean>((resolve) => {
          Dialog.confirm({
            title,
            message,
            confirmText: confirmTitle,
            onConfirm: () => resolve(true),
            onCancel: () => resolve(false),
          });
        }),
      alert: (title, message) => Dialog.alert(title, message),
      runUpdate: async (target) => {
        const result = target.outdated
          ? await updateOutdated({
              environmentId: target.environmentId,
              input: { targetVersion: target.targetVersion },
              fromVersion: target.serverVersion,
            })
          : await updateServer({
              environmentId: target.environmentId,
              input: { targetVersion: target.targetVersion },
            });
        if (!AsyncResult.isFailure(result)) return null;
        const cause = squashAtomCommandFailure(result);
        return cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : m(msg("Update failed."));
      },
    }).finally(() => {
      updateAllPendingRef.current = false;
      setIsUpdatingAll(false);
    });
  }

  const openEnvironment = (environmentId: EnvironmentId) => {
    navigation.navigate("SettingsEnvironmentDetail", { environmentId });
  };
  const handleUpdateEnvironment = (
    environmentId: EnvironmentId,
    updates: { readonly displayUrl: string },
  ) => {
    if (!SHOWCASE_ENABLED) return onUpdateEnvironment(environmentId, updates);
    const actualEnvironment = environmentSections.localEnvironments.find(
      (environment) => environment.environmentId === environmentId,
    );
    const presentedEnvironment = localEnvironments.find(
      (environment) => environment.environmentId === environmentId,
    );
    return onUpdateEnvironment(environmentId, {
      ...updates,
      displayUrl:
        actualEnvironment && presentedEnvironment
          ? resolveShowcaseEnvironmentUpdateDisplayUrl({
              actualDisplayUrl: actualEnvironment.displayUrl,
              presentedDisplayUrl: presentedEnvironment.displayUrl,
              submittedDisplayUrl: updates.displayUrl,
            })
          : updates.displayUrl,
    });
  };

  return (
    <SettingsScreen
      title={gt`Environments`}
      refresh={
        relaySession
          ? {
              accessibilityLabel: gt`Refresh cloud environments`,
              disabled: isRefreshingCloud,
              onPress: () => void refreshCloudEnvironments(),
            }
          : undefined
      }
      actions={[
        ...(hasConnectedEnvironment
          ? [
              {
                accessibilityLabel: gt`Update all`,
                icon: "arrow.up.circle" as const,
                loading: isUpdatingAll,
                disabled: isUpdatingAll,
                tintColor: headerIconColor,
                onPress: () => void handleUpdateAll(),
              },
            ]
          : []),
        {
          accessibilityLabel: gt`Add environment`,
          icon: "plus",
          tintColor: headerIconColor,
          onPress: () => navigation.navigate("SettingsEnvironmentNew"),
        },
      ]}
    >
      <ScrollView
        alwaysBounceVertical
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
        refreshControl={
          relaySession ? (
            <RefreshControl
              refreshing={isRefreshingCloud}
              onRefresh={() => void refreshCloudEnvironments()}
            />
          ) : undefined
        }
      >
        {pinnedEnvironments.length > 0 ? (
          <View collapsable={false} className="mb-5 gap-3">
            <View className="px-1">
              <Text className="text-sm font-t3-bold uppercase text-foreground-muted">
                <T context="section heading for pinned environments">Pinned</T>
              </Text>
            </View>
            <LocalEnvironmentList
              environments={pinnedEnvironments}
              expandedId={null}
              onToggle={openEnvironment}
              opensDetails
              onReconnect={onReconnectEnvironment}
              onRemove={onRemoveEnvironmentPress}
              onSetEnabled={onSetEnvironmentEnabled}
              onSetPinned={onSetEnvironmentPinned}
              onUpdate={handleUpdateEnvironment}
            />
          </View>
        ) : null}

        {/* Its empty state would claim nothing is connected while saved OpenConnect rows are listed below. */}
        {unpinnedLocalEnvironments.length > 0 ||
        (pinnedEnvironments.length === 0 && connectedCloudEnvironments.length === 0) ? (
          <View collapsable={false} className={pinnedEnvironments.length > 0 ? "gap-3" : undefined}>
            {pinnedEnvironments.length > 0 ? (
              <View className="px-1">
                <Text className="text-sm font-t3-bold uppercase text-foreground-muted">
                  <T context="section heading for unpinned environments">Other environments</T>
                </Text>
              </View>
            ) : null}
            <LocalEnvironmentList
              environments={unpinnedLocalEnvironments}
              expandedId={null}
              onToggle={openEnvironment}
              opensDetails
              onReconnect={onReconnectEnvironment}
              onRemove={onRemoveEnvironmentPress}
              onSetEnabled={onSetEnvironmentEnabled}
              onSetPinned={onSetEnvironmentPinned}
              onUpdate={handleUpdateEnvironment}
            />
          </View>
        ) : null}

        {/* Keep connected relays visible and removable without cloud config or sign-in; this component gates discovery. */}
        <CloudEnvironmentRows
          connectedCloudEnvironments={unpinnedCloudEnvironments}
          onOpenEnvironment={openEnvironment}
          onSetEnvironmentEnabled={onSetEnvironmentEnabled}
          onSetEnvironmentPinned={onSetEnvironmentPinned}
          onRemoveEnvironment={onRemoveEnvironmentPress}
          {...(SHOWCASE_ENABLED
            ? {
                showcaseAvailableEnvironments: SHOWCASE_AVAILABLE_CLOUD_ENVIRONMENTS,
                showcaseSignedIn: true,
              }
            : {})}
        />
        <PullRequestRoutingSettings />
      </ScrollView>
    </SettingsScreen>
  );
}

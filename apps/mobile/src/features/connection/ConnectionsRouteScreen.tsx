import { T, useGT } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";

import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { Fragment, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { LocalEnvironmentList } from "./LocalEnvironmentList";
import { PullRequestRoutingSettings } from "./PullRequestRoutingSettings";
import { LinkedEnvironmentsSection } from "./LinkedEnvironmentsSection";
import { LinkSeveralEnvironmentsAction } from "./LinkSeveralEnvironments";

export function ConnectionsRouteScreen() {
  const gt = useGT();
  const {
    connectedEnvironments,
    onReconnectEnvironment,
    onRemoveEnvironmentPress,
    onSetEnvironmentEnabled,
    onSetEnvironmentPinned,
    onUpdateEnvironment,
  } = useRemoteConnections();
  const pinnedEnvironments = connectedEnvironments.filter((environment) => environment.isPinned);
  const unpinnedEnvironments = connectedEnvironments.filter((environment) => !environment.isPinned);
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [expandedId, setExpandedId] = useState<EnvironmentId | null>(null);
  const handleToggle = (environmentId: EnvironmentId) => {
    setExpandedId((prev) => (prev === environmentId ? null : environmentId));
  };

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar
        title={gt`Environments`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Close environments`}
        actions={[
          {
            accessibilityLabel: gt`Add environment`,
            icon: "plus",
            onPress: () => navigation.navigate("ConnectionsNew"),
          },
        ]}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
          paddingHorizontal: 20,
          paddingTop: 16,
        }}
      >
        {pinnedEnvironments.length > 0 ? (
          <View collapsable={false} className="gap-5">
            <View collapsable={false} className="gap-3">
              <View className="px-1">
                <Text className="text-sm font-t3-bold uppercase text-foreground-muted">
                  <T context="section heading for pinned environments">Pinned</T>
                </Text>
              </View>
              <LocalEnvironmentList
                environments={pinnedEnvironments}
                expandedId={expandedId}
                onToggle={handleToggle}
                onReconnect={onReconnectEnvironment}
                onRemove={onRemoveEnvironmentPress}
                onSetEnabled={onSetEnvironmentEnabled}
                onSetPinned={onSetEnvironmentPinned}
                onUpdate={onUpdateEnvironment}
              />
            </View>
            {unpinnedEnvironments.length > 0 ? (
              <View collapsable={false} className="gap-3">
                <View className="px-1">
                  <Text className="text-sm font-t3-bold uppercase text-foreground-muted">
                    <T context="section heading for unpinned environments">Other environments</T>
                  </Text>
                </View>
                <LocalEnvironmentList
                  environments={unpinnedEnvironments}
                  expandedId={expandedId}
                  onToggle={handleToggle}
                  onReconnect={onReconnectEnvironment}
                  onRemove={onRemoveEnvironmentPress}
                  onSetEnabled={onSetEnvironmentEnabled}
                  onSetPinned={onSetEnvironmentPinned}
                  onUpdate={onUpdateEnvironment}
                />
              </View>
            ) : null}
          </View>
        ) : (
          <LocalEnvironmentList
            environments={connectedEnvironments}
            expandedId={expandedId}
            onToggle={handleToggle}
            onReconnect={onReconnectEnvironment}
            onRemove={onRemoveEnvironmentPress}
            onSetEnabled={onSetEnvironmentEnabled}
            onSetPinned={onSetEnvironmentPinned}
            onUpdate={onUpdateEnvironment}
          />
        )}
        {connectedEnvironments
          .filter((environment) => environment.connectionState === "connected")
          .map((environment) => (
            <Fragment key={environment.environmentId}>
              <LinkedEnvironmentsSection
                environmentId={environment.environmentId}
                environmentLabel={environment.environmentLabel}
              />
              <LinkSeveralEnvironmentsAction
                environmentId={environment.environmentId}
                environmentLabel={environment.environmentLabel}
              />
            </Fragment>
          ))}
        <PullRequestRoutingSettings />
      </ScrollView>
    </View>
  );
}

import { useGT } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";

import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { connectionRouteId, savedBearerRoute } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Fragment, useState, type SetStateAction } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { environmentPresentations } from "../../state/presentation";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import type { UrlDraft } from "./ConnectionEnvironmentRow";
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
  const [draftUrls, setDraftUrls] = useState<Readonly<Partial<Record<EnvironmentId, UrlDraft>>>>(
    {},
  );
  const handleToggle = (environmentId: EnvironmentId) => {
    setExpandedId((prev) => (prev === environmentId ? null : environmentId));
  };
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const staleDraft = (Object.keys(draftUrls) as EnvironmentId[]).find((environmentId) => {
    const presentation = presentations.get(environmentId);
    const route = presentation && savedBearerRoute(presentation.entry);
    return draftUrls[environmentId]?.routeId !== (route && connectionRouteId(route.target));
  });
  const handleDraftUrlChange = (
    environmentId: EnvironmentId,
    update: SetStateAction<UrlDraft | undefined>,
  ) => {
    setDraftUrls((prev) => {
      const nextUrl = typeof update === "function" ? update(prev[environmentId]) : update;
      if (nextUrl === undefined) {
        if (!(environmentId in prev)) return prev;
        const next = { ...prev };
        delete next[environmentId];
        return next;
      }
      return prev[environmentId] === nextUrl ? prev : { ...prev, [environmentId]: nextUrl };
    });
  };

  if (staleDraft !== undefined) handleDraftUrlChange(staleDraft, undefined);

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
        <View collapsable={false} className="gap-5">
          {pinnedEnvironments.length > 0 ? (
            <View collapsable={false} className="gap-3">
              <View className="px-1">
                <Text className="text-sm font-t3-bold text-foreground-muted">
                  {gt({ context: "section heading for pinned environments" })`Pinned`.toUpperCase()}
                </Text>
              </View>
              <LocalEnvironmentList
                environments={pinnedEnvironments}
                expandedId={expandedId}
                draftUrls={draftUrls}
                onDraftUrlChange={handleDraftUrlChange}
                onToggle={handleToggle}
                onReconnect={onReconnectEnvironment}
                onRemove={onRemoveEnvironmentPress}
                onSetEnabled={onSetEnvironmentEnabled}
                onSetPinned={onSetEnvironmentPinned}
                onUpdate={onUpdateEnvironment}
              />
            </View>
          ) : null}
          {unpinnedEnvironments.length > 0 || pinnedEnvironments.length === 0 ? (
            <View
              collapsable={false}
              className={pinnedEnvironments.length > 0 ? "gap-3" : undefined}
            >
              {pinnedEnvironments.length > 0 ? (
                <View className="px-1">
                  <Text className="text-sm font-t3-bold text-foreground-muted">
                    {gt({
                      context: "section heading for unpinned environments",
                    })`Other environments`.toUpperCase()}
                  </Text>
                </View>
              ) : null}
              <LocalEnvironmentList
                environments={unpinnedEnvironments}
                expandedId={expandedId}
                draftUrls={draftUrls}
                onDraftUrlChange={handleDraftUrlChange}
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

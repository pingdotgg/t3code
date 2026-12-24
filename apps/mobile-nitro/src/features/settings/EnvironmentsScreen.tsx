import { useAtomValue } from "@effect/atom-react";
import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Fragment, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom, relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PullRequestRoutingSection } from "./PullRequestRoutingSection.tsx";
import { CloudEnvironmentRows, ConnectionEnvironmentRow } from "./EnvironmentRows.tsx";
import { UpdateAllServersSection } from "./UpdateAllServersSection.tsx";
import { LoadBalancingSection } from "./LoadBalancingSection.tsx";

/** apps/mobile's Environments page: this device's environments, then T3 Connect's. */
export function EnvironmentsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()];
  const signedIn = useAtomValue(cloudAccountAtom) !== null;
  const [refreshing, setRefreshing] = useState(false);
  const pinned = presentations.filter((presentation) => presentation.entry.pinned === true);
  const local = presentations.filter(
    (presentation) => presentation.entry.pinned !== true && !hasRelayRoute(presentation.entry),
  );
  const cloud = presentations.filter(
    (presentation) => presentation.entry.pinned !== true && hasRelayRoute(presentation.entry),
  );
  const open = (environmentId: EnvironmentId) => navigation.push("Environment", { environmentId });

  const renderCard = (key: string, items: typeof presentations) => (
    <View
      key={key}
      layout={{ overflow: "hidden" }}
      style={{ background: theme.groupedCard, cornerRadius: 24 }}
    >
      {items.map((presentation, index) => (
        <Fragment key={presentation.entry.target.environmentId}>
          {index === 0 ? null : (
            <View layout={{ height: 1, marginLeft: 16 }} style={{ background: theme.separator }} />
          )}
          <ConnectionEnvironmentRow
            presentation={presentation}
            expanded={false}
            opensDetails
            onToggle={() => open(presentation.entry.target.environmentId)}
          />
        </Fragment>
      ))}
    </View>
  );

  const refresh = () => {
    if (!signedIn || refreshing) return;
    setRefreshing(true);
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined).finally(() =>
      setRefreshing(false),
    );
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        actions={{
          items: [
            ...(signedIn
              ? [
                  {
                    id: "refresh",
                    title: m(msg("Refresh cloud environments")),
                    systemImage: "arrow.clockwise",
                  },
                ]
              : []),
            { id: "add", title: m(msg("Add environment")), systemImage: "plus" },
          ],
          onSelect: (id) => {
            if (id === "add") navigation.push("AddEnvironment", undefined);
            else refresh();
          },
        }}
      />
      <ScrollPage
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={20}
        background={theme.screen}
        {...(signedIn ? { refreshControl: { refreshing, onRefresh: refresh } } : {})}
      >
        {pinned.length > 0 ? (
          <View key="pinned" layout={{ gap: 12, paddingBottom: local.length > 0 ? 20 : 0 }}>
            <Text
              fontSize={14}
              fontWeight="bold"
              color={theme.secondary}
              layout={{ paddingLeft: 4 }}
            >
              {m(msg({ context: "section heading for pinned environments" })`Pinned`).toUpperCase()}
            </Text>
            {renderCard("pinned-card", pinned)}
          </View>
        ) : null}
        {local.length === 0 && pinned.length === 0 && cloud.length === 0 ? (
          <View
            key="empty"
            layout={{
              alignItems: "center",
              gap: 12,
              paddingLeft: 24,
              paddingRight: 24,
              paddingTop: 32,
              paddingBottom: 32,
            }}
            style={{ background: theme.groupedCard, cornerRadius: 24 }}
          >
            <View
              layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
              style={{ background: theme.subtle, cornerRadius: 16 }}
            >
              <Icon
                name="point.3.connected.trianglepath.dotted"
                size={20}
                color={theme.iconMuted}
              />
            </View>
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {m(msg("No environments connected yet."))}
            </Text>
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {m(msg("Tap + to add one."))}
            </Text>
          </View>
        ) : local.length > 0 ? (
          pinned.length > 0 ? (
            <View key="local" layout={{ gap: 12 }}>
              <Text
                fontSize={14}
                fontWeight="bold"
                color={theme.secondary}
                layout={{ paddingLeft: 4 }}
              >
                {m(
                  msg({ context: "section heading for unpinned environments" })`Other environments`,
                ).toUpperCase()}
              </Text>
              {renderCard("local-card", local)}
            </View>
          ) : (
            renderCard("local", local)
          )
        ) : null}
        <CloudEnvironmentRows key="cloud" connected={cloud} onOpenEnvironment={open} />
        {presentations.length > 1 ? (
          <View key="update-all" layout={{ paddingTop: 24 }}>
            <UpdateAllServersSection
              connected={presentations.some(
                ({ entry, connection }) => entry.enabled && connection.phase === "connected",
              )}
            />
          </View>
        ) : null}
        {presentations.length > 1 ? (
          <View key="load-balancing" layout={{ paddingTop: 24 }}>
            <LoadBalancingSection
              environments={presentations.map(({ entry }) => ({
                environmentId: entry.target.environmentId,
                label: entry.target.label,
              }))}
            />
          </View>
        ) : null}
        <PullRequestRoutingSection key="pull-request-routing" />
      </ScrollPage>
    </View>
  );
}

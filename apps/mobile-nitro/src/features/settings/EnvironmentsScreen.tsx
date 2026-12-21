import { useAtomValue } from "@effect/atom-react";
import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { Fragment, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { msg, part, plural } from "gt-i18n";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom, relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ChoiceRow } from "./controls.tsx";
import { CloudEnvironmentRows, ConnectionEnvironmentRow } from "./EnvironmentRows.tsx";

const RETENTION_DAY_CHOICES: ReadonlyArray<number> = [1, 3, 7, 14, 30];

const retentionLabel = (count: number, m: MessageResolver) =>
  m(
    msg`${plural({ count }, { one: part`Older than ${{ count }} day`, other: part`Older than ${{ count }} days` })}`,
  );

/** How old a sandbox connection saved on this device may get before it is removed. */
function SandboxConnectionRetentionSection() {
  const m = useMessages();
  const loaded = useAtomValue(preferencesLoadedAtom);
  const retentionDays = useAtomValue(preferencesAtom).sandboxConnectionRetentionDays;
  const choices =
    retentionDays === null || RETENTION_DAY_CHOICES.includes(retentionDays)
      ? RETENTION_DAY_CHOICES
      : [...RETENTION_DAY_CHOICES, retentionDays].sort((a, b) => a - b);
  return (
    <GroupedSection
      title={m(msg("Remove old sandbox connections"))}
      footer={m(
        msg(
          "Removes sandbox connections saved on this device that have not been used for this long. Pinned and connected ones stay.",
        ),
      )}
    >
      {choices.map((days) => (
        <ChoiceRow
          key={days}
          title={retentionLabel(days, m)}
          selected={loaded && retentionDays === days}
          onPress={() => void savePreferences({ sandboxConnectionRetentionDays: days })}
        />
      ))}
      <ChoiceRow
        key="never"
        title={m(msg("Never"))}
        selected={loaded && retentionDays === null}
        onPress={() => void savePreferences({ sandboxConnectionRetentionDays: null })}
      />
    </GroupedSection>
  );
}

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
              {m(
                msg({ context: "section heading for pinned environments" })`Pinned`,
              ).toLocaleUpperCase()}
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
                ).toLocaleUpperCase()}
              </Text>
              {renderCard("local-card", local)}
            </View>
          ) : (
            renderCard("local", local)
          )
        ) : null}
        <CloudEnvironmentRows key="cloud" connected={cloud} onOpenEnvironment={open} />
        <View key="sandbox-retention" layout={{ paddingTop: 20 }}>
          <SandboxConnectionRetentionSection />
        </View>
      </ScrollPage>
    </View>
  );
}

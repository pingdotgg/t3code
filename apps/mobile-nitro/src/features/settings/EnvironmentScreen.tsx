import { useAtomValue } from "@effect/atom-react";
import { connectionCatalogDisplayUrl, hasRelayRoute } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useNavigation, useRoute } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { phaseColor, phaseLabel } from "./environmentStatus.ts";
import { ProvidersSection, RoutesSection, ServerUpdateSection } from "./EnvironmentSections.tsx";
import { StatusDot } from "./EnvironmentsScreen.tsx";

export function EnvironmentScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId } = useRoute().params as SettingsRoutes["Environment"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));

  if (presentation === null) {
    return <View layout={{ flex: 1 }} style={{ background: theme.screen }} />;
  }
  const entry = presentation.entry;
  const phase = presentation.connection.phase;

  return (
    <ScrollView style={{ background: theme.screen }}>
      <ScrollViewContent
        layout={{
          paddingTop: 16,
          paddingBottom: 24,
          paddingLeft: 16,
          paddingRight: 16,
          gap: 28,
        }}
      >
        <View layout={{ alignItems: "center", gap: 8, paddingTop: 8 }}>
          <Text fontSize={26} fontWeight="bold" color={theme.foreground}>
            {entry.target.label}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <StatusDot color={phaseColor(theme, phase)} />
            <Text fontSize={15} color={theme.secondary}>
              {hasRelayRoute(entry)
                ? `${phaseLabel[phase]} through T3 Connect`
                : `${phaseLabel[phase]} · ${connectionCatalogDisplayUrl(entry) ?? ""}`}
            </Text>
          </View>
          {presentation.connection.error === null ? null : (
            <Text
              fontSize={14}
              color={theme.danger}
              numberOfLines={0}
              layout={{ paddingLeft: 12, paddingRight: 12 }}
            >
              {presentation.connection.error}
            </Text>
          )}
        </View>
        <GroupedSection>
          <GroupedRow
            icon="arrow.clockwise"
            title="Reconnect"
            onPress={() =>
              void runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId)
            }
          />
          <GroupedRow
            icon={entry.enabled ? "pause.circle" : "play.circle"}
            title={entry.enabled ? "Disable" : "Enable"}
            onPress={() =>
              void runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
                environmentId,
                enabled: !entry.enabled,
              })
            }
          />
        </GroupedSection>
        <RoutesSection environmentId={environmentId} />
        <ServerUpdateSection
          environmentId={environmentId}
          connected={phase === "connected"}
          outdated={entry.serverUpdateRequired === true}
        />
        {phase === "connected" ? <ProvidersSection environmentId={environmentId} /> : null}
        <GroupedSection footer="Removing forgets this environment and its saved credential on this device.">
          <GroupedRow
            icon="trash"
            title="Remove environment"
            tint={theme.danger}
            onPress={() =>
              void runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId).then(
                (result) => {
                  if (result._tag === "Success") navigation.goBack();
                },
              )
            }
          />
        </GroupedSection>
      </ScrollViewContent>
    </ScrollView>
  );
}

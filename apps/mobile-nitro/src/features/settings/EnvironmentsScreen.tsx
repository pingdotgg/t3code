import { useAtomValue } from "@effect/atom-react";
import { connectionCatalogDisplayUrl, hasRelayRoute } from "@t3tools/client-runtime/connection";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { phaseColor, phaseLabel } from "./environmentStatus.ts";

export function StatusDot(props: { readonly color: string }) {
  return (
    <View layout={{ width: 9, height: 9 }} style={{ background: props.color, cornerRadius: 4.5 }} />
  );
}

export function EnvironmentsScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);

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
        {presentations.size === 0 ? (
          <Text fontSize={15} color={theme.secondary} numberOfLines={0} layout={{ paddingLeft: 4 }}>
            No environments yet. Pair one of your machines with a link, or sign in to T3 Connect.
          </Text>
        ) : (
          <GroupedSection>
            {[...presentations.values()].map((presentation) => {
              const entry = presentation.entry;
              const relay = hasRelayRoute(entry);
              return (
                <GroupedRow
                  key={entry.target.environmentId}
                  title={entry.target.label}
                  subtitle={`${relay ? "T3 Connect" : (connectionCatalogDisplayUrl(entry) ?? "")}\n${phaseLabel[presentation.connection.phase]}`}
                  accessory={
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      {relay ? <Icon name="cloud" size={15} color={theme.secondary} /> : null}
                      <StatusDot color={phaseColor(theme, presentation.connection.phase)} />
                    </View>
                  }
                  chevron
                  onPress={() =>
                    navigation.push("Environment", { environmentId: entry.target.environmentId })
                  }
                />
              );
            })}
          </GroupedSection>
        )}
        <GroupedSection title="Add">
          <GroupedRow
            icon="link"
            title="Pair with a link"
            chevron
            onPress={() => navigation.push("AddEnvironment", undefined)}
          />
          <GroupedRow
            icon="cloud"
            title="T3 Connect"
            chevron
            onPress={() => navigation.push("Connect", undefined)}
          />
        </GroupedSection>
      </ScrollViewContent>
    </ScrollView>
  );
}

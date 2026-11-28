import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { GroupedRow, GroupedSection, LargeTitle } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";

export function SettingsScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const account = useAtomValue(cloudAccountAtom);

  return (
    <ScrollView style={{ background: theme.screen }}>
      <ScrollViewContent layout={{ paddingBottom: 24, gap: 28 }}>
        <LargeTitle title="Settings" topInset={0} />
        <View layout={{ paddingLeft: 16, paddingRight: 16, gap: 28 }}>
          <GroupedSection title="Connections">
            <GroupedRow
              icon="desktopcomputer"
              title="Environments"
              detail={String(catalog.entries.size)}
              chevron
              onPress={() => navigation.push("Environments", undefined)}
            />
            <GroupedRow
              icon="cloud"
              title="T3 Connect"
              detail={account === null ? "Signed out" : (account.email ?? "Signed in")}
              chevron
              onPress={() => navigation.push("Connect", undefined)}
            />
          </GroupedSection>
          <GroupedSection
            title="About"
            footer="A trial port of the mobile app to React Nitro. It shares @t3tools/client-runtime with the other clients."
          >
            <GroupedRow icon="atom" title="Renderer" detail="React Nitro alpha.17" />
            <GroupedRow icon="cpu" title="JavaScript engine" detail="Hermes" />
          </GroupedSection>
        </View>
      </ScrollViewContent>
    </ScrollView>
  );
}

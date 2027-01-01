import { useAtomValue } from "@effect/atom-react";
import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { cloudAccountAtom, relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { optOutOfConnectOnboarding } from "./connectOnboarding.ts";
import { CloudEnvironmentRows } from "./EnvironmentRows.tsx";

/** apps/mobile's ConnectOnboardingRouteScreen: switch on the account's T3 Connect environments. */
export function ConnectOnboardingScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const account = useAtomValue(cloudAccountAtom);
  const cloud = [...useAtomValue(environmentPresentations.presentationsAtom).values()].filter(
    (presentation) => hasRelayRoute(presentation.entry),
  );
  const [refreshing, setRefreshing] = useState(false);

  const refresh = () => {
    if (account === null || refreshing) return;
    setRefreshing(true);
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined).finally(() =>
      setRefreshing(false),
    );
  };

  // Saved before dismissing, so a quick sign-out and sign-in cannot outrun the write.
  const dontShowAgain = async () => {
    if (account !== null) await optOutOfConnectOnboarding(account.userId).catch(() => undefined);
    if (navigation.isFocused()) navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        {...(account === null
          ? {}
          : {
              actions: {
                items: [
                  {
                    id: "refresh",
                    title: m(msg("Refresh environments")),
                    systemImage: "arrow.clockwise",
                  },
                ],
                onSelect: refresh,
              },
            })}
      />
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={20}
        {...(account === null ? {} : { refreshControl: { refreshing, onRefresh: refresh } })}
      >
        {account === null ? (
          <View
            key="signed-out"
            layout={{ padding: 20 }}
            style={{ background: theme.groupedCard, cornerRadius: 24 }}
          >
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(
                msg`Sign in to your CabriCode account to set up ${{ product: "CabriCode Cloud" }}.`,
              )}
            </Text>
          </View>
        ) : (
          <CloudEnvironmentRows key="environments" connected={cloud} />
        )}
        {account === null ? null : (
          <View key="opt-out" layout={{ alignItems: "center" }}>
            <Button
              label={m(msg("Don't show this again"))}
              tone="text"
              onPress={() => void dontShowAgain()}
            />
          </View>
        )}
      </ScrollPage>
    </View>
  );
}

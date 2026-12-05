import { createNativeStackScreen } from "@react-navigation/native-stack";

import { pageRoute } from "../../layout/route-options";
import { SettingsAgentKeyRouteScreen } from "./SettingsAgentKeyRouteScreen";
import { SettingsAgentKeysRouteScreen } from "./SettingsAgentKeysRouteScreen";
import { SettingsKeysRouteScreen } from "./SettingsKeysRouteScreen";
import { SettingsSecretProviderRouteScreen } from "./SettingsSecretProviderRouteScreen";

// Settings pages, spread into the root stack's. No linking paths: a link would carry the ids and
// names in a URL, and these pages are only reached from the Providers page.
const settingsPage = () => pageRoute({ itemStyle: "standard" });

export const KEYS_SCREENS = {
  SettingsKeys: createNativeStackScreen({
    screen: SettingsKeysRouteScreen,
    options: settingsPage(),
  }),
  SettingsAgentKeys: createNativeStackScreen({
    screen: SettingsAgentKeysRouteScreen,
    options: settingsPage(),
  }),
  SettingsAgentKey: createNativeStackScreen({
    screen: SettingsAgentKeyRouteScreen,
    options: settingsPage(),
  }),
  SettingsSecretProvider: createNativeStackScreen({
    screen: SettingsSecretProviderRouteScreen,
    options: settingsPage(),
  }),
};

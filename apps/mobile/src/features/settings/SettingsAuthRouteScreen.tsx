import { useNavigation } from "@react-navigation/native";
import { useEffect } from "react";
import { Platform } from "react-native";

import { AccountView, openAccount } from "../cloud/AccountSheet";
import { hasCloudPublicConfig } from "../cloud/publicConfig";

// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function SettingsAuthRouteScreen() {
  if (!hasCloudPublicConfig()) return null;
  return Platform.OS === "ios" ? <AccountLinkRedirect /> : <AndroidAccountRoute />;
}

function AndroidAccountRoute() {
  const navigation = useNavigation();
  return <AccountView onClose={() => navigation.goBack()} />;
}

/** iOS shows the account in its own sheet (see `openAccount`); a link here hands off to it. */
function AccountLinkRedirect() {
  const navigation = useNavigation();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a deep link landed on this route; open the account sheet and leave the route
  useEffect(() => {
    openAccount();
    navigation.goBack();
  }, [navigation]);
  return null;
}

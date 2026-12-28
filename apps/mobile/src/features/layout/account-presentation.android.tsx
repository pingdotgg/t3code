import * as Atom from "effect/reactivity/Atom";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { AccountView } from "../cloud/AccountView";
import { hasCloudPublicConfig } from "../cloud/publicConfig";

/** Opens sign-in, or the account profile when signed in. Android shows it as a route. */
export function openAccount() {
  rootNavigationRef.navigate("SettingsAuth");
}

export const accountSheetPresentedAtom = Atom.make(false);

export function AccountSheetHost() {
  return null;
}

export function AccountRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  if (!hasCloudPublicConfig()) return null;
  const close = () => navigation.goBack();
  return (
    <View collapsable={false} className="flex-1 bg-header">
      <AppBar title={gt`Account`} onClose={close} />
      <ScreenContent avoidsKeyboard>
        <AccountView onClose={close} />
      </ScreenContent>
    </View>
  );
}

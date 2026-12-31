import * as Atom from "effect/reactivity/Atom";
import { useNavigation } from "@react-navigation/native";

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
  const navigation = useNavigation();
  return hasCloudPublicConfig() ? <AccountView onClose={() => navigation.goBack()} /> : null;
}

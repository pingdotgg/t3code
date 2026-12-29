import { useNavigation } from "@react-navigation/native";

import { AccountView } from "../cloud/AccountView";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { accountSheetPresentedAtom, openAccount } from "./account-sheet";

export { accountSheetPresentedAtom, openAccount };

export function AccountSheetHost() {
  return null;
}

export function AccountRouteScreen() {
  const navigation = useNavigation();
  return hasCloudPublicConfig() ? <AccountView onClose={() => navigation.goBack()} /> : null;
}

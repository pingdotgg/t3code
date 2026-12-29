import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";
import { AccountView } from "../cloud/AccountView";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import {
  accountSheetAtom,
  accountSheetPresentedAtom,
  closeAccount,
  openAccount,
} from "./account-sheet";

export { accountSheetPresentedAtom, openAccount };

const hostLayersAtom = Atom.make<readonly object[]>([]).pipe(Atom.keepAlive);

/**
 * Mounted at the app root and in each full-screen modal screen. The sheet presents from the
 * topmost controller in its host's window, and a full-screen modal takes the screens under it
 * out of the window, so the most recently mounted host presents it.
 */
export function AccountSheetHost() {
  const [layer] = useState(() => ({}));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this host as a presentation layer while it is mounted
  useEffect(() => {
    appAtomRegistry.update(hostLayersAtom, (layers) => [...layers, layer]);
    return () =>
      appAtomRegistry.update(hostLayersAtom, (layers) => layers.filter((l) => l !== layer));
  }, [layer]);
  const ownsSheet = useAtomValue(hostLayersAtom).at(-1) === layer;
  const presentation = useAtomValue(accountSheetAtom);
  function onDismiss() {
    appAtomRegistry.set(accountSheetAtom, "closed");
  }
  const containerStyle = useResolveClassNames("bg-sheet");
  if (!ownsSheet || presentation === "closed" || !hasCloudPublicConfig()) return null;
  return (
    <FormSheet
      isOpen={presentation === "open"}
      nativeContainerStyle={containerStyle}
      onDismiss={onDismiss}
      onNativeDismiss={onDismiss}
    >
      <View collapsable={false} className="absolute inset-0">
        <AccountView onClose={closeAccount} />
      </View>
    </FormSheet>
  );
}

/**
 * A `settings/auth` link lands on this route; it leaves and hands off to the sheet. The sheet
 * opens on unmount, which native-stack delays until the route's dismissal has finished, so it
 * never presents over the closing route.
 */
export function AccountRouteScreen() {
  const navigation = useNavigation();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a deep link landed on this route; leave it and open the account sheet once it is gone
  useEffect(() => {
    navigation.goBack();
    return openAccount;
  }, [navigation]);
  return null;
}

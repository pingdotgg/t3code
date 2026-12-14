import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState } from "react";
import { Platform, View } from "react-native";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";
import { Atom } from "effect/reactivity";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { hasCloudPublicConfig } from "./publicConfig";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T3 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

const accountSheetOpenAtom = Atom.make(false).pipe(Atom.keepAlive);

/**
 * Opens sign-in, or the account profile when signed in. On iOS Clerk's views need a sheet of
 * their own: the iPhone Duo's side rail never takes the bars of Clerk's navigation stack inside
 * a native-stack screen.
 */
export function openAccount() {
  if (Platform.OS === "ios") appAtomRegistry.set(accountSheetOpenAtom, true);
  else rootNavigationRef.navigate("SettingsAuth");
}

function closeAccount() {
  appAtomRegistry.set(accountSheetOpenAtom, false);
}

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
  const open = useAtomValue(accountSheetOpenAtom) && ownsSheet;
  // Stays mounted until the dismissal animation ends, after `open` turns false.
  const [shown, setShown] = useState(false);
  if (open && !shown) setShown(true);
  const containerStyle = useResolveClassNames("bg-sheet");
  if (!shown || !hasCloudPublicConfig()) return null;
  return (
    <FormSheet
      isOpen={open}
      nativeContainerStyle={containerStyle}
      onDismiss={() => setShown(false)}
      onNativeDismiss={() => {
        closeAccount();
        setShown(false);
      }}
    >
      <View collapsable={false} className="absolute inset-0">
        <AccountView onClose={closeAccount} />
      </View>
    </FormSheet>
  );
}

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
export function AccountView(props: { readonly onClose: () => void }) {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  // Fixed once Clerk loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);
  const { onClose } = props;

  // Clerk reports sign-in and sign-out only through its auth store (the native views and the
  // T3 Connect page can each change it), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when Clerk's auth store reports a sign-in or sign-out
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {shownSignedIn === null ? null : shownSignedIn ? (
        <UserProfileView
          customPages={USER_PROFILE_CUSTOM_PAGES}
          isDismissible={false}
          onHostBack={onClose}
        />
      ) : (
        <AuthView isDismissible={false} onHostBack={onClose} />
      )}
    </View>
  );
}

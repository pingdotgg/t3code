import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { beginPhoneSetupAuth, endPhoneSetupAuth } from "../cloud/connectOnboarding";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { T3ConnectProfilePage } from "../cloud/T3ConnectProfilePage";

type SettingsAuthRouteParams = {
  readonly returnTo?: "connect";
};

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T3 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function SettingsAuthRouteScreen({
  route,
}: StaticScreenProps<SettingsAuthRouteParams | undefined>) {
  return hasCloudPublicConfig() ? (
    <ConfiguredSettingsAuthRouteScreen returnTo={route?.params?.returnTo} />
  ) : null;
}

function ConfiguredSettingsAuthRouteScreen({
  returnTo,
}: {
  readonly returnTo?: "connect" | undefined;
}) {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const navigation = useNavigation();
  const handleHostBack = () => navigation.goBack();
  const returnToConnect = returnTo === "connect";
  const [enteredSignedIn] = useState(isSignedIn === true);
  // Once signed in during ordinary account management, stay on the profile view so signing out
  // pops back instead of flashing the sign-in form.
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn === true);
  if (!returnToConnect && isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);
  const returnedRef = useRef(false);
  const signedInRef = useRef(isSignedIn === true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- suppresses the separate onboarding sheet while phone setup owns this sign-in and clears it if the user cancels
  useEffect(() => {
    if (!returnToConnect) {
      endPhoneSetupAuth();
      return;
    }
    if (enteredSignedIn) return;
    beginPhoneSetupAuth();
    return () => {
      // Keep the one-shot flag armed across unmount after sign-in so async cloudAccountService
      // activation still consumes it; clear only when the user cancelled without signing in.
      if (!signedInRef.current) endPhoneSetupAuth();
    };
  }, [enteredSignedIn, returnToConnect]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns directly to the calling setup screen once Clerk finishes signing in
  useEffect(() => {
    if (isSignedIn === true) {
      signedInRef.current = true;
    }
    if (returnToConnect && isLoaded && isSignedIn === true && !returnedRef.current) {
      returnedRef.current = true;
      navigation.goBack();
    }
  }, [isLoaded, isSignedIn, navigation, returnToConnect]);

  // Clerk reports sign-out only through its auth store (the native profile view
  // and the T3 Connect page can both sign out), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when Clerk's auth store reports a sign-out from the profile view or Connect page
  useEffect(() => {
    if (!returnToConnect && hasBeenSignedIn && isLoaded && isSignedIn === false) {
      navigation.goBack();
    }
  }, [hasBeenSignedIn, isLoaded, isSignedIn, navigation, returnToConnect]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {isLoaded ? (
        returnToConnect && !enteredSignedIn ? (
          isSignedIn ? null : (
            <AuthView isDismissible={false} onHostBack={handleHostBack} />
          )
        ) : hasBeenSignedIn ? (
          <UserProfileView
            customPages={USER_PROFILE_CUSTOM_PAGES}
            isDismissible={false}
            onHostBack={handleHostBack}
          />
        ) : (
          <AuthView isDismissible={false} onHostBack={handleHostBack} />
        )
      ) : null}
    </View>
  );
}

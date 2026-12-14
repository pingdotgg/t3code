import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { Toolbar } from "../../components/ui/Toolbar";
import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { NativeStackScreenOptions } from "../../native/StackHeader";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { T3ConnectProfilePage } from "../cloud/T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T3 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function SettingsAuthRouteScreen() {
  return hasCloudPublicConfig() ? <ConfiguredSettingsAuthRouteScreen /> : null;
}

function ConfiguredSettingsAuthRouteScreen() {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const navigation = useNavigation();
  const handleHostBack = () => navigation.goBack();
  const gt = useGT();
  // Clerk's back item sits in a navigation stack nested in this screen's, and the Duo's
  // side rail only takes items from the outer bar, so the screen's own header owns it there.
  const ownsBackItem = (useNativeLayoutMetrics()?.verticalBarEdge ?? "none") !== "none";
  const onHostBack = ownsBackItem ? undefined : handleHostBack;
  // Once signed in, stay on the profile view so signing out pops back instead of
  // flashing the sign-in form.
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn === true);
  if (isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);

  // Clerk reports sign-out only through its auth store (the native profile view
  // and the T3 Connect page can both sign out), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when Clerk's auth store reports a sign-out from the profile view or Connect page
  useEffect(() => {
    if (hasBeenSignedIn && isLoaded && isSignedIn === false) {
      navigation.goBack();
    }
  }, [hasBeenSignedIn, isLoaded, isSignedIn, navigation]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {ownsBackItem ? (
        <>
          <NativeStackScreenOptions
            options={{ headerShown: true, headerTransparent: true, title: "" }}
          />
          <Toolbar placement="left">
            <Toolbar.Button
              icon="chevron.left"
              accessibilityLabel={gt`Back`}
              onPress={handleHostBack}
            />
          </Toolbar>
        </>
      ) : null}
      {isLoaded ? (
        hasBeenSignedIn ? (
          <UserProfileView
            customPages={USER_PROFILE_CUSTOM_PAGES}
            isDismissible={false}
            onHostBack={onHostBack}
          />
        ) : (
          <AuthView isDismissible={false} onHostBack={onHostBack} />
        )
      ) : null}
    </View>
  );
}

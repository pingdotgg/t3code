import { useNavigation } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { useCloudAuth } from "../cloud/CloudAuthProvider";
import { OpenConnectAuthView } from "../cloud/OpenConnectAuthView";
import { OpenConnectProfileView } from "../cloud/OpenConnectProfileView";
import { hasCloudPublicConfig } from "../cloud/publicConfig";

// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function SettingsAuthRouteScreen() {
  return hasCloudPublicConfig() ? <ConfiguredSettingsAuthRouteScreen /> : null;
}

function ConfiguredSettingsAuthRouteScreen() {
  const { isLoaded, isSignedIn } = useCloudAuth();
  const navigation = useNavigation();
  const handleHostBack = () => navigation.goBack();
  // Once signed in, stay on the profile view so signing out pops back instead of
  // flashing the sign-in form.
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn);
  if (isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when OpenConnect's auth store reports a sign-out from the profile view or Connect page
  useEffect(() => {
    if (hasBeenSignedIn && isLoaded && !isSignedIn) {
      navigation.goBack();
    }
  }, [hasBeenSignedIn, isLoaded, isSignedIn, navigation]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {isLoaded ? (
        hasBeenSignedIn ? (
          <OpenConnectProfileView onHostBack={handleHostBack} />
        ) : (
          <OpenConnectAuthView onHostBack={handleHostBack} />
        )
      ) : null}
    </View>
  );
}

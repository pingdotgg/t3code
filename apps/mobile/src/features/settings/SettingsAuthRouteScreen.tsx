import { useAuth, useSSO } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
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
      {isLoaded ? (
        hasBeenSignedIn ? (
          <UserProfileView
            customPages={USER_PROFILE_CUSTOM_PAGES}
            isDismissible={false}
            onHostBack={handleHostBack}
          />
        ) : (
          <>
            <View className="flex-1">
              <AuthView isDismissible={false} onHostBack={handleHostBack} />
            </View>
            {Platform.OS === "android" ? <GoogleBrowserSignIn /> : null}
          </>
        )
      ) : null}
    </View>
  );
}

/**
 * AuthView's Google button uses Android Credential Manager. On phones with many
 * Google accounts its account picker can die with TransactionTooLargeException
 * before reporting anything back, so the button silently does nothing. The
 * browser OAuth flow never touches Credential Manager.
 */
function GoogleBrowserSignIn() {
  const gt = useGT();
  const { startSSOFlow } = useSSO();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = () => {
    setPending(true);
    setError(null);
    void signInWithGoogleInBrowser(startSSOFlow).then(
      () => setPending(false),
      (cause: unknown) => {
        setPending(false);
        setError(cause instanceof Error ? cause.message : gt`Try again.`);
      },
    );
  };

  return (
    <View className="border-t border-border-subtle">
      <ListActionRow
        icon="safari"
        label={gt`Continue with Google in browser`}
        description={gt`Use this if the Google button does nothing.`}
        loading={pending}
        onPress={signIn}
      />
      {error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

async function signInWithGoogleInBrowser(startSSOFlow: ReturnType<typeof useSSO>["startSSOFlow"]) {
  const { createdSessionId, setActive } = await startSSOFlow({ strategy: "oauth_google" });
  if (createdSessionId && setActive) await setActive({ session: createdSessionId });
}

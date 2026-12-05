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
import { SafeAreaView } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { reconcileNativeClerkAuth } from "../cloud/reconcileNativeClerkAuth";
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
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const navigation = useNavigation();
  const handleHostBack = () => navigation.goBack();
  // Once signed in, stay on the profile view so signing out pops back instead of
  // flashing the sign-in form.
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn === true);
  if (isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);
  const [authRouteState, setAuthRouteState] = useState<"checking" | "auth-view" | "sync-failed">(
    isSignedIn === true ? "auth-view" : "checking",
  );

  // Reconcile with the native Clerk SDK before mounting AuthView so a desynced
  // signed-in native session opens the profile instead of failing with session_exists.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles JS Clerk against native Clerk before mounting AuthView when JS reports signed out
  useEffect(() => {
    if (!isLoaded || hasBeenSignedIn || authRouteState !== "checking") {
      return;
    }
    let active = true;
    void reconcileNativeClerkAuth().then((result) => {
      if (!active) return;
      if (result === "signed-out") {
        setAuthRouteState("auth-view");
      } else if (result === "sync-failed") {
        setAuthRouteState("sync-failed");
      }
    });
    return () => {
      active = false;
    };
  }, [authRouteState, hasBeenSignedIn, isLoaded]);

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
        ) : authRouteState === "auth-view" ? (
          <AuthView isDismissible={false} onHostBack={handleHostBack} />
        ) : (
          <SafeAreaView edges={["top", "bottom"]} className="flex-1">
            <SheetHeader presentation="inline" title={gt`T3 Account`} onClose={handleHostBack} />
            <View className="flex-1 items-center justify-center">
              {authRouteState === "checking" ? (
                <AppActivityIndicator />
              ) : (
                <EmptyState
                  variant="plain"
                  title={gt`Couldn't sync your account`}
                  detail={gt`Check your internet connection and try again to load your account session.`}
                  actionLabel={gt`Try Again`}
                  onAction={() => setAuthRouteState("checking")}
                />
              )}
            </View>
          </SafeAreaView>
        )
      ) : null}
    </View>
  );
}

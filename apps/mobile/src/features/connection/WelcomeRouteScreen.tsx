import { useAuth } from "@clerk/expo";
import { AuthView } from "@clerk/expo/native-components";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { CompactBrandTitle } from "../../components/CompactBrandTitle";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { beginPhoneSetupAuth, endPhoneSetupAuth } from "../cloud/connectOnboarding";
import { openSettings } from "../settings/settings-navigation";
import { T3ConnectComputerPicker } from "./T3ConnectComputerPicker";

/**
 * The full-screen first run: sign in, pick a computer, land in its threads. Launch opens it
 * for an app with no environment, and Home's empty state opens it again.
 *
 * Sign-in is Clerk's own view, shown in place, so every method it supports works here and
 * none of them needs a second screen.
 */
export function WelcomeRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const signedOut = isLoaded && isSignedIn !== true;
  const signedInRef = useRef(isSignedIn === true);

  // This screen lists the computers after sign-in, so the separate setup sheet must not also
  // open. Each sign-in uses the hold up, so every return to signed out sets it again.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds back the setup sheet, which a module outside React presents
  useEffect(() => {
    signedInRef.current = isSignedIn === true;
    if (signedOut) beginPhoneSetupAuth();
  }, [isSignedIn, signedOut]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the hold when the screen closes without a sign-in; after one, the account service uses it up
  useEffect(
    () => () => {
      if (!signedInRef.current) endPhoneSetupAuth();
    },
    [],
  );

  return (
    <View
      collapsable={false}
      className="flex-1 bg-screen"
      style={{ paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, 12) }}
    >
      {/* The brand sits where Home's header has it, so closing reads as one surface. */}
      <View className="h-[44px] flex-row items-center justify-between pl-[16px] pr-[15px]">
        <CompactBrandTitle accessibilityLabel="T3 Code" />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Close`}
          hitSlop={8}
          onPress={() => navigation.goBack()}
          className="size-[34px] items-center justify-center rounded-full bg-grouped-card active:opacity-70"
        >
          <SymbolView
            name="xmark"
            size={12}
            weight="bold"
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      </View>
      {signedOut ? (
        <View collapsable={false} className="flex-1 overflow-hidden">
          <AuthView isDismissible={false} />
        </View>
      ) : (
        <ScrollView
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          className="flex-1"
          contentContainerStyle={{
            flexGrow: 1,
            alignItems: "center",
            paddingHorizontal: 16,
            paddingTop: 24,
            paddingBottom: 4,
          }}
        >
          <View className="w-full max-w-[430px] grow justify-center">
            <T3ConnectComputerPicker
              variant="landing"
              active={focused}
              autoOpenSingleComputer
              signsInElsewhere
              onSelectedLive={() => {
                if (navigation.isFocused()) navigation.goBack();
              }}
            />
          </View>
        </ScrollView>
      )}
      <View className="items-center gap-1 px-6 pt-2">
        {signedOut ? (
          <Text className="text-center text-sm text-foreground-muted">
            <T>Use the same account as on your computer.</T>
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityHint={gt`Pair directly with a QR code or address`}
          // A reset: the pairing form replaces this screen instead of opening under it.
          onPress={() => openSettings(navigation, "SettingsEnvironmentNew", { mode: "direct" })}
          className="h-11 items-center justify-center active:opacity-70"
        >
          <Text className="text-sm font-t3-medium text-foreground-muted">
            {gt`Connect locally instead`}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

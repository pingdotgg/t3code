import { useAuth } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, StatusBar, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { preloadWelcomeArt, WelcomeIntro } from "../../components/ui/WelcomeIntro";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { releaseLaunchSplashForWelcome } from "../../lib/launch-splash";
import { resetRootStack } from "../../lib/root-stack-reset";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { environmentCatalog } from "../../connection/catalog";
import { openAccount } from "../layout/account-presentation";

// Backgrounds match the native splash and the edges of the welcome artwork.
const palettes = {
  dark: {
    background: "#000000",
    foreground: "#ffffff",
    muted: "#aaa9b2",
    underline: "#626168",
    statusBar: "light-content",
  },
  light: {
    background: "#ffffff",
    foreground: "#000000",
    muted: "#6c6b74",
    underline: "#b4b3ba",
    statusBar: "dark-content",
  },
} as const;

export function WelcomeRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const insets = useSafeAreaInsets();
  const signIn = gt`Sign in to ${{ product: "T3 Connect" }}`;
  const pair = gt`Connect locally instead`;
  const focused = useIsFocused();
  const colors = palettes[useControlTheme().colorScheme];
  const { isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const paired = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.entries.size > 0,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- React mounts Welcome before iOS presents it; hiding the launch splash before then shows what is under it.
  useEffect(
    () =>
      navigation.addListener("transitionEnd", (event) => {
        if (event.data.closing) return;
        releaseLaunchSplashForWelcome();
        uncoverSignOut?.();
      }),
    [navigation],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clerk and pairing finish outside this screen. Leave any link or subsequent setup sheet in control.
  useEffect(() => {
    if (focused) {
      if (isSignedIn || paired) navigation.goBack();
      return;
    }
    const routes = navigation.getState()?.routes;
    if (
      isSignedIn &&
      routes?.at(-2)?.name === "Welcome" &&
      routes.at(-1)?.name === "SettingsAuth"
    ) {
      resetRootStack(navigation, (state) => ({
        ...state,
        index: state.index - 2,
        routes: state.routes.slice(0, -2),
      }));
    }
  }, [focused, isSignedIn, navigation, paired]);

  return (
    <View className="flex-1" style={{ backgroundColor: colors.background }}>
      {focused ? <StatusBar barStyle={colors.statusBar} /> : null}
      <ScreenScrollView
        contentInsetAdjustmentBehavior="never"
        showsVerticalScrollIndicator={false}
        alwaysBounceVertical={false}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingTop: insets.top,
          paddingBottom: Math.max(insets.bottom, 20) + 24,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        <WelcomeIntro>
          <Text
            accessibilityRole="header"
            className="text-center font-t3-bold"
            style={{ fontSize: 32, lineHeight: 39, letterSpacing: -1.25, color: colors.foreground }}
          >
            {gt`Welcome to ${{ product: "T3 Code" }}`}
          </Text>
          <Text
            className="mt-3 max-w-[246px] text-center"
            style={{ fontSize: 17, lineHeight: 24, color: colors.muted }}
          >
            {gt`Sign in once to connect to all your computers.`}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={signIn}
            onPress={openAccount}
            className="mt-9 min-h-[54px] w-full flex-row items-center justify-center gap-2.5 rounded-[18px] px-4 py-3 active:opacity-75"
            style={{ backgroundColor: colors.foreground }}
          >
            <Text
              className="shrink text-center font-t3-bold"
              style={{ fontSize: 17, color: colors.background }}
            >
              {signIn}
            </Text>
            <SymbolView
              name="arrow.right"
              size={17}
              weight="semibold"
              tintColor={colors.background}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pair}
            accessibilityHint={gt`Pair with a QR code or address`}
            onPress={() => navigation.navigate("ConnectionsNew", { mode: "direct" })}
            className="mt-1.5 min-h-[54px] w-full items-center justify-center px-4 py-3 active:opacity-70"
          >
            <Text
              className="text-center underline"
              style={{ fontSize: 15, color: colors.muted, textDecorationColor: colors.underline }}
            >
              {pair}
            </Text>
          </Pressable>
        </WelcomeIntro>
      </ScreenScrollView>
    </View>
  );
}

const SIGN_OUT_FADE_MS = 250;
// Bundled images decode in a few frames; the limits keep a failed decode or a stuck navigation
// from holding the cover.
const SIGN_OUT_PRELOAD_MS = 1_500;
const SIGN_OUT_COVER_MS = 4_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let uncoverSignOut: (() => void) | null = null;

/**
 * Signing out removes the account's environments in the background. With none left the app has
 * nothing to show, so it fades to Welcome's background and opens Welcome behind it. Welcome's
 * route cannot fade itself: a modal cross-dissolve dims both screens over the black window.
 */
export function WelcomeAfterSignOut() {
  const { isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const empty = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) =>
    catalog.isReady ? catalog.entries.size === 0 : undefined,
  );
  const { colorScheme } = useControlTheme();
  const colors = palettes[colorScheme];
  const wasSignedIn = useRef(false);
  const [covering, setCovering] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clerk and the catalog change outside React; a sign-out that empties the catalog starts the cover.
  useEffect(() => {
    if (isSignedIn) wasSignedIn.current = true;
    if (isSignedIn !== false || !empty || !wasSignedIn.current) return;
    wasSignedIn.current = false;
    setCovering(true);
  }, [empty, isSignedIn]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets the root navigator once the cover is opaque and drops the cover when Welcome reports it is on screen.
  useEffect(() => {
    if (!covering) return;
    const uncover = () => setCovering(false);
    uncoverSignOut = uncover;
    let cancelled = false;
    // Welcome's first frame must already hold the decoded artwork, as at launch.
    void Promise.all([
      Promise.race([preloadWelcomeArt(colorScheme).catch(() => {}), wait(SIGN_OUT_PRELOAD_MS)]),
      wait(SIGN_OUT_FADE_MS),
    ]).then(() => {
      if (cancelled) return;
      whenRootNavigationReady(() =>
        resetRootStack(rootNavigationRef, (state) => {
          const home = state.routes.find((route) => route.name === "Home") ?? { name: "Home" };
          return { ...state, index: 1, routes: [home, { name: "Welcome" }] };
        }),
      );
    });
    const limit = setTimeout(uncover, SIGN_OUT_COVER_MS);
    return () => {
      cancelled = true;
      clearTimeout(limit);
      if (uncoverSignOut === uncover) uncoverSignOut = null;
    };
  }, [colorScheme, covering]);

  if (!covering) return null;
  return (
    <Animated.View
      entering={FadeIn.duration(SIGN_OUT_FADE_MS)}
      style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]}
    />
  );
}

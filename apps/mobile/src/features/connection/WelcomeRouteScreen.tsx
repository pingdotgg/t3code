import { useAuth, useClerk, useSSO } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import * as Application from "expo-application";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, StatusBar, StyleSheet, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { CompactBrandTitle } from "../../components/CompactBrandTitle";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { resetRootStack } from "../../lib/root-stack-reset";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { AuthProviderIcon, type AuthOAuthProvider } from "../cloud/AuthProviderIcons";
import { WELCOME_DIRECT_SSO_SUPPORTED } from "../cloud/welcomeSsoSupport";
import { accountSheetPresentedAtom, openAccount } from "../layout/account-presentation";

// Backgrounds match the native splash.
const palettes = {
  dark: { background: "#000000", foreground: "#ffffff", statusBar: "light-content" },
  light: { background: "#ffffff", foreground: "#000000", statusBar: "dark-content" },
} as const;

type WelcomeOAuthStrategy = "oauth_apple" | "oauth_github" | "oauth_google";

const OAUTH_PROVIDERS: ReadonlyArray<{
  readonly id: AuthOAuthProvider;
  readonly strategy: WelcomeOAuthStrategy;
  readonly label: string;
}> = [
  { id: "github", strategy: "oauth_github", label: "GitHub" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- provider brand name stays in English
  { id: "google", strategy: "oauth_google", label: "Google" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- provider brand name stays in English
  { id: "apple", strategy: "oauth_apple", label: "Apple" },
];

function enabledOAuthProviders(clerk: object): ReadonlyArray<(typeof OAUTH_PROVIDERS)[number]> {
  const env =
    "__internal_environment" in clerk
      ? (
          clerk as {
            __internal_environment?: {
              userSettings?: { authenticatableSocialStrategies?: readonly string[] };
            };
          }
        ).__internal_environment
      : undefined;
  const social = env?.userSettings?.authenticatableSocialStrategies;
  // Unknown settings show every row; known settings show only what the instance turns on.
  if (!social) return OAUTH_PROVIDERS;
  return OAUTH_PROVIDERS.filter((provider) => social.includes(provider.strategy));
}

type WelcomeSsoResult = "signed_in" | "cancelled" | "fallback" | "error";

async function runWelcomeSso(
  startSSOFlow: ReturnType<typeof useSSO>["startSSOFlow"],
  strategy: WelcomeOAuthStrategy,
  isCurrent: () => boolean,
): Promise<WelcomeSsoResult> {
  try {
    const result = await startSSOFlow({
      strategy,
      // Clerk authorizes only this callback for a registered native app.
      redirectUrl: `${Application.applicationId}://callback`,
    });
    // Leaving or starting another method retired this attempt while Clerk finished it.
    if (!isCurrent()) return "cancelled";
    if (result.createdSessionId && result.setActive) {
      await result.setActive({ session: result.createdSessionId });
      return "signed_in";
    }
    const sessionType = String(result.authSessionResult?.type ?? "");
    if (sessionType === "cancel" || sessionType === "dismiss") {
      return "cancelled";
    }
    // Second factor, client trust, or missing sign-up fields fall back to Clerk's native AuthView.
    return "fallback";
  } catch {
    return "error";
  }
}

export function WelcomeRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const insets = useSafeAreaInsets();
  const pair = gt`Connect locally instead`;
  const focused = useIsFocused();
  const accountPresented = useAtomValue(accountSheetPresentedAtom);
  const colors = palettes[useControlTheme().colorScheme];
  const clerk = useClerk();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const { startSSOFlow } = useSSO();
  const attemptRef = useRef(0);
  const [busyProvider, setBusyProvider] = useState<AuthOAuthProvider | null>(null);
  const paired = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.entries.size > 0,
  );
  const providers = !WELCOME_DIRECT_SSO_SUPPORTED
    ? []
    : isLoaded
      ? enabledOAuthProviders(clerk)
      : OAUTH_PROVIDERS;
  // Clerk keeps this on the client through a sign-out. Codes, passwords and passkeys all start
  // from the email row.
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk's client, not an environment RPC client
  const lastStrategy = isLoaded ? (clerk.client?.lastAuthenticationStrategy ?? null) : null;
  const lastUsed = gt({ context: "badge on the sign-in method used last time" })`Last used`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Welcome is on screen once iOS finishes presenting it; the sign-out cover can lift then.
  useEffect(
    () =>
      navigation.addListener("transitionEnd", (event) => {
        if (!event.data.closing) uncoverSignOut?.();
      }),
    [navigation],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clerk and pairing finish outside this screen. Leave any link or subsequent setup sheet in control.
  useEffect(() => {
    if (accountPresented) return;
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
  }, [accountPresented, focused, isSignedIn, navigation, paired]);

  const handleOAuth = async (provider: (typeof OAUTH_PROVIDERS)[number]) => {
    if (busyProvider !== null || !isLoaded) return;
    const current = ++attemptRef.current;
    const isCurrent = () => current === attemptRef.current;
    setBusyProvider(provider.id);
    const outcome = await runWelcomeSso(startSSOFlow, provider.strategy, isCurrent);
    if (!isCurrent()) return;
    setBusyProvider(null);
    if (outcome === "fallback") {
      openAccount();
    } else if (outcome === "error") {
      Dialog.alert(gt`Could not sign in`, gt`Try again, or connect locally instead.`);
    }
  };

  const openFallbackAuth = () => {
    attemptRef.current += 1;
    setBusyProvider(null);
    openAccount();
  };

  const openLocalPairing = () => {
    attemptRef.current += 1;
    setBusyProvider(null);
    // Replace Welcome with [Home, ConnectionsNew] so Back lands on Home instead of trapping the user.
    resetRootStack(navigation, (state) => {
      const home = state.routes.find((route) => route.name === "Home") ?? { name: "Home" };
      return {
        ...state,
        index: 1,
        routes: [home, { name: "ConnectionsNew", params: { mode: "direct" } }],
      };
    });
  };

  if (isSignedIn) {
    return (
      <View
        className="flex-1 items-center justify-center"
        style={{ backgroundColor: colors.background }}
      >
        <AppActivityIndicator />
      </View>
    );
  }

  const emailLastUsed = lastStrategy !== null && !lastStrategy.startsWith("oauth_");
  const leadStrategy = emailLastUsed
    ? null
    : (providers.find((provider) => provider.strategy === lastStrategy) ?? providers[0])?.strategy;

  return (
    <View
      className="flex-1"
      style={{
        backgroundColor: colors.background,
        paddingTop: insets.top,
        paddingBottom: Math.max(insets.bottom, 12),
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {focused ? <StatusBar barStyle={colors.statusBar} /> : null}
      {/* The brand sits where Home's header has it, so leaving reads as one surface. */}
      <View className="h-[64px] flex-row items-center pl-5">
        <CompactBrandTitle accessibilityLabel="T3 Code" size={36 / 21} bold showStage={false} />
      </View>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="never"
        showsVerticalScrollIndicator={false}
        alwaysBounceVertical={false}
        contentContainerStyle={{
          flexGrow: 1,
          alignItems: "center",
          paddingHorizontal: 16,
          paddingTop: 24,
          paddingBottom: 4,
        }}
      >
        <View className="w-full max-w-[430px] grow justify-end gap-7">
          <Text
            accessibilityRole="header"
            className="px-1 font-t3-bold text-[36px] leading-[40px] tracking-[-1px] text-foreground"
          >
            <T>
              Sign in{" "}
              <Text className="font-t3-bold text-foreground-muted">
                with the account on your computer.
              </Text>
            </T>
          </Text>
          {/* Inset to the headline's text edge, which lines up with the brand. */}
          <View className="gap-2.5 px-1">
            {providers.length === 0 ? (
              <SignInRow
                prominent
                label={gt`Sign in to ${{ product: "T3 Connect" }}`}
                disabled={!isLoaded}
                onPress={openFallbackAuth}
              />
            ) : (
              <>
                {providers.map((provider) => {
                  const prominent = provider.strategy === leadStrategy;
                  return (
                    <SignInRow
                      key={provider.id}
                      label={gt`Continue with ${{ provider: provider.label }}`}
                      prominent={prominent}
                      badge={lastStrategy === provider.strategy ? lastUsed : undefined}
                      loading={busyProvider === provider.id}
                      disabled={!isLoaded || busyProvider !== null}
                      onPress={() => void handleOAuth(provider)}
                      icon={
                        <AuthProviderIcon
                          provider={provider.id}
                          size={20}
                          color={prominent ? colors.background : colors.foreground}
                        />
                      }
                    />
                  );
                })}
                <SignInRow
                  label={gt`Continue with email`}
                  prominent={emailLastUsed}
                  badge={emailLastUsed ? lastUsed : undefined}
                  disabled={busyProvider !== null}
                  onPress={openFallbackAuth}
                  icon={
                    <SymbolView
                      name="envelope"
                      size={20}
                      tintColor={emailLastUsed ? colors.background : colors.foreground}
                      type="monochrome"
                    />
                  }
                />
              </>
            )}
          </View>
        </View>
      </ScreenScrollView>
      <View className="w-full px-5">
        <Pressable
          accessibilityRole="button"
          accessibilityHint={gt`Pair with a QR code or address`}
          onPress={openLocalPairing}
          className="h-[52px] w-full max-w-[422px] self-center items-center justify-center rounded-full active:opacity-70"
        >
          <Text className="text-base font-t3-medium text-foreground-muted">{pair}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * A full-width row with its icon held at the leading edge and its label centered, so a stack
 * of them lines up whatever the label lengths.
 */
function SignInRow({
  label,
  icon,
  prominent = false,
  badge,
  loading = false,
  disabled = false,
  onPress,
}: {
  readonly label: string;
  readonly icon?: ReactNode;
  /** The one high-contrast button of the stack. */
  readonly prominent?: boolean;
  readonly badge?: string | undefined;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={badge}
      accessibilityState={{ disabled, busy: loading }}
      disabled={disabled}
      onPress={onPress}
      className={cn(
        "h-[52px] flex-row items-center justify-center rounded-full px-14 active:opacity-80",
        prominent ? "bg-foreground" : "bg-grouped-card",
        disabled && !loading && "opacity-50",
      )}
    >
      <View className="absolute left-5 h-6 w-6 items-center justify-center">
        {loading ? (
          <AppActivityIndicator
            colorClassName={prominent ? "accent-screen" : "accent-icon-muted"}
          />
        ) : (
          icon
        )}
      </View>
      <Text
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.8}
        className={cn("text-base font-t3-medium", prominent ? "text-screen" : "text-foreground")}
      >
        {label}
      </Text>
      {badge ? (
        // On the top edge, clear of the label however long a translation makes it.
        <View className="absolute -top-2 right-5 rounded-full bg-grouped-card px-2 py-0.5">
          <Text className="text-3xs font-t3-medium text-foreground-muted">{badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

const SIGN_OUT_FADE_MS = 250;
// Keeps a stuck navigation from holding the cover.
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
  const accountPresented = useAtomValue(accountSheetPresentedAtom);
  const wasSignedIn = useRef(false);
  const [cover, setCover] = useState<"hidden" | "fading" | "ready">("hidden");
  const covering = cover !== "hidden";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clerk and the catalog change outside React; a sign-out that empties the catalog starts the cover.
  useEffect(() => {
    if (isSignedIn) wasSignedIn.current = true;
    if (isSignedIn !== false || !empty || !wasSignedIn.current) return;
    wasSignedIn.current = false;
    setCover("fading");
  }, [empty, isSignedIn]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the cover until Welcome reports its native presentation has finished.
  useEffect(() => {
    if (!covering) return;
    const uncover = () => setCover("hidden");
    uncoverSignOut = uncover;
    let cancelled = false;
    void wait(SIGN_OUT_FADE_MS).then(() => {
      if (!cancelled) setCover("ready");
    });
    const limit = setTimeout(uncover, SIGN_OUT_COVER_MS);
    return () => {
      cancelled = true;
      clearTimeout(limit);
      if (uncoverSignOut === uncover) uncoverSignOut = null;
    };
  }, [covering]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- UIKit cannot present Welcome until the account sheet has finished dismissing.
  useEffect(() => {
    if (cover !== "ready" || accountPresented) return;
    whenRootNavigationReady(() =>
      resetRootStack(rootNavigationRef, (state) => {
        const home = state.routes.find((route) => route.name === "Home") ?? { name: "Home" };
        return { ...state, index: 1, routes: [home, { name: "Welcome" }] };
      }),
    );
  }, [accountPresented, cover]);

  if (!covering) return null;
  return (
    <Animated.View
      entering={FadeIn.duration(SIGN_OUT_FADE_MS)}
      style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]}
    />
  );
}

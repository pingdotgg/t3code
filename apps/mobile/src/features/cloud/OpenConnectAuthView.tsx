import type { OpenConnectOAuthProvider } from "@t3tools/contracts/openconnect";
import IconBrandApple from "@tabler/icons-react-native/IconBrandApple";
import IconBrandGithub from "@tabler/icons-react-native/IconBrandGithub";
import IconBrandGoogle from "@tabler/icons-react-native/IconBrandGoogle";
import IconChevronLeft from "@tabler/icons-react-native/IconChevronLeft";
import IconKey from "@tabler/icons-react-native/IconKey";
import IconShieldLock from "@tabler/icons-react-native/IconShieldLock";
import IconWorld from "@tabler/icons-react-native/IconWorld";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { useCloudAuth } from "./CloudAuthProvider";
import { useOpenConnectTheme } from "./openConnectTheme";

export function OpenConnectAuthView(props: { readonly onHostBack: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { colors, borderRadius } = useOpenConnectTheme();
  const { discovery, discoveryError, fetchDiscovery, signIn } = useCloudAuth();

  const [isLoadingDiscovery, setIsLoadingDiscovery] = useState(discovery === null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches OpenConnect discovery metadata from the relay on mount
  useEffect(() => {
    let active = true;
    void fetchDiscovery()
      .catch(() => undefined)
      .finally(() => {
        if (active) setIsLoadingDiscovery(false);
      });
    return () => {
      active = false;
    };
  }, [fetchDiscovery]);

  const handleSignIn = async (provider?: string) => {
    if (pendingAction !== null) return;
    const actionKey = provider ?? "passkey";
    const signInInput = provider ? { provider } : undefined;
    setPendingAction(actionKey);
    setErrorMessage(null);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    try {
      const result = await signIn(signInInput);
      setPendingAction(null);
      if (result.status === "signed_in") {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (error) {
      setPendingAction(null);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setErrorMessage(error instanceof Error ? error.message : gt("Could not sign in."));
    }
  };

  const handleRetryDiscovery = () => {
    setIsLoadingDiscovery(true);
    setErrorMessage(null);
    void fetchDiscovery()
      .catch(() => undefined)
      .finally(() => {
        setIsLoadingDiscovery(false);
      });
  };

  const passkeysEnabled = discovery?.passkeys_enabled ?? true;
  const providers = discovery?.providers_enabled ?? [];

  return (
    <View collapsable={false} className="flex-1" style={{ backgroundColor: colors.background }}>
      <View
        className="flex-row items-center justify-between px-4 pb-3"
        style={{
          paddingTop: Math.max(insets.top, 12),
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Back")}
          hitSlop={10}
          onPress={props.onHostBack}
          className="size-10 items-center justify-center active:opacity-60"
        >
          <IconChevronLeft size={22} color={colors.foreground} />
        </Pressable>
        <Text className="text-base font-t3-semibold" style={{ color: colors.foreground }}>
          {gt("Sign in")}
        </Text>
        <View className="size-10" />
      </View>

      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 28,
          paddingBottom: Math.max(insets.bottom, 20) + 20,
          gap: 16,
        }}
      >
        <View
          className="p-5"
          style={{
            backgroundColor: colors.neutral,
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius,
            gap: 12,
          }}
        >
          <Text className="pb-1 text-lg font-t3-semibold" style={{ color: colors.foreground }}>
            OpenConnect
          </Text>

          <Pressable
            accessibilityRole="button"
            accessibilityState={{
              disabled: pendingAction !== null,
              busy: pendingAction === "passkey",
            }}
            disabled={pendingAction !== null}
            onPress={() => void handleSignIn()}
            className="min-h-12 flex-row items-center justify-center gap-2.5 px-4 active:opacity-80 disabled:opacity-60"
            style={{
              backgroundColor: colors.primary,
              borderRadius,
            }}
          >
            {pendingAction === "passkey" ? (
              <ActivityIndicator color={colors.primaryForeground} size="small" />
            ) : passkeysEnabled ? (
              <IconKey size={18} color={colors.primaryForeground} />
            ) : (
              <IconWorld size={18} color={colors.primaryForeground} />
            )}
            <Text
              className="text-base font-t3-semibold"
              style={{ color: colors.primaryForeground }}
            >
              {passkeysEnabled ? gt("Continue with Passkey") : gt("Continue in browser")}
            </Text>
          </Pressable>

          {providers.map((provider) => (
            <ProviderSignInButton
              key={provider}
              provider={provider}
              busy={pendingAction === provider}
              disabled={pendingAction !== null}
              colors={colors}
              borderRadius={borderRadius}
              onPress={() => void handleSignIn(provider)}
            />
          ))}

          {isLoadingDiscovery ? (
            <View className="flex-row items-center justify-center gap-2 pt-1">
              <ActivityIndicator color={colors.mutedForeground} size="small" />
            </View>
          ) : null}

          {discoveryError && discovery === null ? (
            <Pressable
              accessibilityRole="button"
              disabled={isLoadingDiscovery}
              onPress={handleRetryDiscovery}
              className="items-center py-2 active:opacity-60"
            >
              <Text className="text-sm font-t3-medium" style={{ color: colors.mutedForeground }}>
                {gt("Reload sign-in options")}
              </Text>
            </Pressable>
          ) : null}

          {errorMessage ? (
            <Text className="pt-1 text-center text-sm" style={{ color: colors.danger }}>
              {errorMessage}
            </Text>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

function ProviderSignInButton(props: {
  readonly provider: OpenConnectOAuthProvider;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly colors: ReturnType<typeof useOpenConnectTheme>["colors"];
  readonly borderRadius: number;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const label =
    props.provider === "apple"
      ? gt("Continue with Apple")
      : props.provider === "github"
        ? gt("Continue with GitHub")
        : props.provider === "google"
          ? gt("Continue with Google")
          : gt("Continue with SSO");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled, busy: props.busy }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-12 flex-row items-center justify-center gap-2.5 px-4 active:opacity-80 disabled:opacity-60"
      style={{
        backgroundColor: props.colors.input,
        borderColor: props.colors.border,
        borderWidth: 1,
        borderRadius: props.borderRadius,
      }}
    >
      {props.busy ? (
        <ActivityIndicator color={props.colors.foreground} size="small" />
      ) : props.provider === "apple" ? (
        <IconBrandApple size={18} color={props.colors.foreground} />
      ) : props.provider === "github" ? (
        <IconBrandGithub size={18} color={props.colors.foreground} />
      ) : props.provider === "google" ? (
        <IconBrandGoogle size={18} color={props.colors.foreground} />
      ) : (
        <IconShieldLock size={18} color={props.colors.foreground} />
      )}
      <Text className="text-base font-t3-medium" style={{ color: props.colors.inputForeground }}>
        {label}
      </Text>
    </Pressable>
  );
}

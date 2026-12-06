import { useAuth, useUser } from "@clerk/expo";
import { useSignIn, useSignUp } from "@clerk/expo/legacy";
import { AuthView, UserProfileView } from "@clerk/expo/native-components";
import { useNavigation } from "@react-navigation/native";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Modal, Platform, Pressable, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { T3_CODE_BRAND_MARK_SOURCE } from "../../components/brandAssets";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { RowPressable } from "../../components/ui/RowPressable";
import { AuthProviderIcon, type AuthOAuthProvider } from "../cloud/AuthProviderIcons";
import {
  extractClerkErrorMessage,
  runEmailStartFlow,
  runOAuthSignInFlow,
  runPasswordSignInFlow,
  runPrepareEmailCodeFlow,
  runVerifyCodeFlow,
  type AuthFlowOutcome,
  type EmailAuthStep,
  type SupportedOAuthStrategy,
} from "../cloud/clerkAuthFlows";
import { HostRequestsSection } from "../cloud/HostRequestsSection";
import {
  useManagedRelayEnvironments,
  useManagedRelayHostRequests,
} from "../cloud/managedRelayState";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { T3ConnectServersSection } from "../cloud/T3ConnectProfilePage";

const AUTH_BRAND_LOGO = (
  <View
    collapsable={false}
    accessibilityElementsHidden
    importantForAccessibility="no-hide-descendants"
    style={{ width: 52, height: 64, paddingBottom: 12 }}
  >
    <Image
      source={T3_CODE_BRAND_MARK_SOURCE}
      accessibilityIgnoresInvertColors
      style={{ width: 52, height: 52, borderRadius: 14 }}
    />
  </View>
);

const OAUTH_PROVIDERS: ReadonlyArray<{
  readonly id: AuthOAuthProvider;
  readonly label: string;
  readonly strategy: SupportedOAuthStrategy;
}> = [
  // oxlint-disable-next-line t3code/no-untranslated-copy -- identity provider brand name
  { id: "apple", label: "Apple", strategy: "oauth_apple" },
  { id: "github", label: "GitHub", strategy: "oauth_github" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- identity provider brand name
  { id: "google", label: "Google", strategy: "oauth_google" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- identity provider brand name
  { id: "microsoft", label: "Microsoft", strategy: "oauth_microsoft" },
];

function userInitials(name: string | null | undefined, email: string | null | undefined): string {
  const source = name?.trim() || email?.trim() || "";
  if (!source) return "T3";
  const parts = source.split(/\s+/u).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  return source.slice(0, 1).toUpperCase();
}

// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function SettingsAuthRouteScreen() {
  return hasCloudPublicConfig() ? <ConfiguredSettingsAuthRouteScreen /> : null;
}

function ConfiguredSettingsAuthRouteScreen() {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const navigation = useNavigation();
  const handleClose = () => navigation.goBack();
  // Once signed in, stay on the account screen so signing out pops back instead of
  // flashing the sign-in form.
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn === true);
  if (isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);
  // Keep Clerk's native AuthView modal mounted outside the signed-in branch so pending
  // session tasks can finish before dismissal.
  const [showNativeAuthModal, setShowNativeAuthModal] = useState(false);

  // Clerk reports sign-out through its auth store (our Sign out row and Clerk's native
  // security sheet can both sign out), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the modal when Clerk's auth store reports a sign-out
  useEffect(() => {
    if (hasBeenSignedIn && isLoaded && isSignedIn === false) {
      navigation.goBack();
    }
  }, [hasBeenSignedIn, isLoaded, isSignedIn, navigation]);

  if (!isLoaded) {
    return (
      <FitSheet header={null} contentContainerClassName="px-5 pt-5 pb-8">
        <View collapsable={false} className="w-full max-w-[520px] self-center">
          <View className="flex-row justify-end">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close`}
              onPress={handleClose}
              className="size-9 items-center justify-center rounded-full active:bg-subtle-strong"
            >
              <SymbolView
                name="xmark"
                size={16}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>
          </View>
          <View className="min-h-36 items-center justify-center">
            <AppActivityIndicator colorClassName="accent-foreground-muted" />
          </View>
        </View>
      </FitSheet>
    );
  }

  return (
    <>
      {hasBeenSignedIn ? (
        <SignedInAccountScreen onClose={handleClose} />
      ) : (
        <SignInAccountScreen
          onClose={handleClose}
          onOpenNativeAuth={() => setShowNativeAuthModal(true)}
        />
      )}

      <Modal
        visible={showNativeAuthModal}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setShowNativeAuthModal(false)}
      >
        <View collapsable={false} className="flex-1 bg-clerk-page">
          <AuthView
            isDismissible
            logo={AUTH_BRAND_LOGO}
            logoMaxHeight={64}
            preferredEmailStrategy="email_code"
            onDismiss={() => setShowNativeAuthModal(false)}
          />
        </View>
      </Modal>
    </>
  );
}

function AuthActionButton(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly loading?: boolean;
}) {
  const disabled = Boolean(props.disabled || props.loading);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled, busy: Boolean(props.loading) }}
      disabled={disabled}
      onPress={props.onPress}
      className={
        disabled
          ? "min-h-12 w-full flex-row items-center justify-center gap-2 rounded-[10px] bg-foreground/40 px-4"
          : "min-h-12 w-full flex-row items-center justify-center gap-2 rounded-[10px] bg-foreground px-4 active:opacity-80"
      }
    >
      {props.loading ? <AppActivityIndicator colorClassName="accent-screen" /> : null}
      <Text className="font-t3-bold text-[15px] text-screen">{props.label}</Text>
    </Pressable>
  );
}

function SignInAccountScreen(props: {
  readonly onClose: () => void;
  readonly onOpenNativeAuth: () => void;
}) {
  const gt = useGT();
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const { isLoaded: isSignInLoaded, signIn, setActive } = useSignIn();
  const { isLoaded: isSignUpLoaded, signUp } = useSignUp();

  const [step, setStep] = useState<EmailAuthStep>({ kind: "start" });
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [isInputFocused, setIsInputFocused] = useState(false);
  const [activeOAuth, setActiveOAuth] = useState<AuthOAuthProvider | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const busy = isSubmitting || activeOAuth !== null;

  const applyOutcome = (outcome: AuthFlowOutcome, fallbackMessage: string) => {
    if (outcome.kind === "step") {
      setCode("");
      setPassword("");
      setStep(outcome.step);
      return;
    }
    if (outcome.kind === "fallback") {
      props.onOpenNativeAuth();
      return;
    }
    if (outcome.kind === "error") {
      setErrorMessage(extractClerkErrorMessage(outcome.error, fallbackMessage));
    }
  };

  const handleOAuthPress = async (
    provider: AuthOAuthProvider,
    providerLabel: string,
    strategy: SupportedOAuthStrategy,
  ) => {
    if (!isSignInLoaded || !isSignUpLoaded || !signIn || !signUp || !setActive || busy) return;
    setErrorMessage(null);
    setActiveOAuth(provider);
    const outcome = await runOAuthSignInFlow({ signIn, signUp, setActive, strategy });
    if (outcome.kind === "error" && outcome.phase === "missing_redirect") {
      setErrorMessage(gt`Could not start sign-in. Try again or use another method.`);
    } else {
      applyOutcome(outcome, gt`Could not sign in with ${{ provider: providerLabel }}.`);
    }
    setActiveOAuth(null);
  };

  const handleEmailContinue = async () => {
    const trimmed = email.trim();
    if (!trimmed || !isSignInLoaded || !isSignUpLoaded || !signIn || !signUp || busy) return;
    setErrorMessage(null);
    setIsSubmitting(true);
    const outcome = await runEmailStartFlow({ signIn, signUp, email: trimmed });
    const fallback =
      outcome.kind === "error" && outcome.phase === "sign_up"
        ? gt`Could not create an account for this email address.`
        : gt`Could not continue with this email address.`;
    applyOutcome(outcome, fallback);
    setIsSubmitting(false);
  };

  const handleVerifyCode = async () => {
    const trimmedCode = code.trim();
    if (
      !trimmedCode ||
      !isSignInLoaded ||
      !isSignUpLoaded ||
      !signIn ||
      !signUp ||
      !setActive ||
      busy
    ) {
      return;
    }
    if (step.kind !== "email_code" && step.kind !== "second_factor") return;
    setErrorMessage(null);
    setIsSubmitting(true);
    const outcome = await runVerifyCodeFlow({
      signIn,
      signUp,
      setActive,
      step,
      code: trimmedCode,
    });
    const fallback =
      outcome.kind === "error" && outcome.phase === "incomplete"
        ? gt`Verification is incomplete. Try again or use another method.`
        : gt`That code did not work. Check it and try again.`;
    applyOutcome(outcome, fallback);
    setIsSubmitting(false);
  };

  const handlePasswordSubmit = async () => {
    if (!password || !isSignInLoaded || !signIn || !setActive || busy || step.kind !== "password") {
      return;
    }
    setErrorMessage(null);
    setIsSubmitting(true);
    const outcome = await runPasswordSignInFlow({
      signIn,
      setActive,
      email: step.email,
      password,
    });
    const fallback =
      outcome.kind === "error" && outcome.phase === "incomplete"
        ? gt`Could not complete sign-in. Try again or use another method.`
        : gt`Incorrect password. Try again.`;
    applyOutcome(outcome, fallback);
    setIsSubmitting(false);
  };

  const switchToPassword = () => {
    if (step.kind !== "email_code") return;
    const emailCodeFactor = (signIn?.supportedFirstFactors ?? []).find(
      (factor) => factor.strategy === "email_code",
    );
    setErrorMessage(null);
    setPassword("");
    setStep({
      kind: "password",
      email: step.email,
      canUseEmailCode: Boolean(emailCodeFactor && "emailAddressId" in emailCodeFactor),
      emailAddressId:
        emailCodeFactor && "emailAddressId" in emailCodeFactor
          ? emailCodeFactor.emailAddressId
          : null,
    });
  };

  const switchToEmailCode = async () => {
    if (step.kind !== "password" || !signIn || !step.emailAddressId || busy) return;
    setErrorMessage(null);
    setIsSubmitting(true);
    const outcome = await runPrepareEmailCodeFlow({
      signIn,
      email: step.email,
      emailAddressId: step.emailAddressId,
    });
    applyOutcome(outcome, gt`Could not send a verification code.`);
    setIsSubmitting(false);
  };

  const resetToStart = () => {
    setErrorMessage(null);
    setCode("");
    setPassword("");
    setStep({ kind: "start" });
  };

  return (
    <>
      <FitSheet
        header={null}
        avoidsKeyboard
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerClassName="px-5 pt-5"
      >
        <View collapsable={false} className="w-full max-w-[520px] gap-4 self-center">
          <View collapsable={false} className="flex-row items-center gap-3">
            <View className="rounded-[10px] border border-border/70 p-px">
              <Image
                source={T3_CODE_BRAND_MARK_SOURCE}
                accessibilityIgnoresInvertColors
                style={{ width: 38, height: 38, borderRadius: 9 }}
              />
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="font-t3-bold text-lg text-foreground">
                {gt`${{ account: "T3 Account" }}`}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Remote servers and notifications</T>
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close`}
              onPress={props.onClose}
              className="size-9 items-center justify-center rounded-full active:bg-subtle-strong"
            >
              <SymbolView
                name="xmark"
                size={16}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>
          </View>

          <View className="h-px bg-border/60" />

          {errorMessage ? (
            <View
              collapsable={false}
              className="flex-row items-start gap-2.5 rounded-[10px] border border-danger-border bg-danger px-3.5 py-2.5"
            >
              <SymbolView
                name="exclamationmark.circle"
                size={16}
                tintColorClassName="accent-danger-foreground"
                type="monochrome"
              />
              <Text textRole="footnote" className="min-w-0 flex-1 text-danger-foreground">
                {errorMessage}
              </Text>
            </View>
          ) : null}

          {step.kind === "start" ? (
            <>
              <View collapsable={false}>
                <Text textRole="footnote" className="mb-1 font-t3-medium text-foreground-muted">
                  {gt`Continue with`}
                </Text>
                {OAUTH_PROVIDERS.map((provider, index) => {
                  const isLoading = activeOAuth === provider.id;
                  return (
                    <View key={provider.id} collapsable={false}>
                      <RowPressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Continue with ${{ provider: provider.label }}`}
                        accessibilityState={{ disabled: busy, busy: isLoading }}
                        disabled={busy || !isSignInLoaded}
                        onPress={() =>
                          void handleOAuthPress(provider.id, provider.label, provider.strategy)
                        }
                        android_ripple={{ color: rippleStyle.backgroundColor }}
                        unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
                      >
                        <View className="min-h-12.5 flex-row items-center gap-3.5 py-2.5">
                          <AuthProviderIcon provider={provider.id} size={18} />
                          <Text className="min-w-0 flex-1 font-t3-medium text-[15px] text-foreground">
                            {provider.label}
                          </Text>
                          {isLoading ? (
                            <AppActivityIndicator
                              colorClassName="accent-foreground-muted"
                              size="small"
                            />
                          ) : (
                            <SymbolView
                              name="chevron.right"
                              size={14}
                              tintColorClassName="accent-chevron"
                              type="monochrome"
                              weight="semibold"
                            />
                          )}
                        </View>
                      </RowPressable>
                      {index < OAUTH_PROVIDERS.length - 1 ? (
                        <View className="h-px bg-border/50" />
                      ) : null}
                    </View>
                  );
                })}
              </View>

              <View className="h-px bg-border/60" />

              <View collapsable={false} className="gap-2.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`Email`}
                </Text>
                <AppTextInput
                  value={email}
                  onChangeText={(value) => {
                    setEmail(value);
                    if (errorMessage) setErrorMessage(null);
                  }}
                  onFocus={() => setIsInputFocused(true)}
                  onBlur={() => setIsInputFocused(false)}
                  placeholder={gt`Email address`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="email"
                  keyboardType="email-address"
                  textContentType="emailAddress"
                  returnKeyType="go"
                  editable={!busy}
                  onSubmitEditing={() => void handleEmailContinue()}
                  className={
                    isInputFocused
                      ? "min-h-12 rounded-[10px] border-foreground/45 px-3.5 py-2.5 text-[15px]"
                      : "min-h-12 rounded-[10px] px-3.5 py-2.5 text-[15px]"
                  }
                />
                <AuthActionButton
                  label={gt`Continue`}
                  loading={isSubmitting}
                  disabled={busy || email.trim().length === 0 || !isSignInLoaded}
                  onPress={() => void handleEmailContinue()}
                />
              </View>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`More sign-in options`}
                disabled={busy}
                onPress={props.onOpenNativeAuth}
                className="flex-row items-center justify-center gap-1 self-center py-1.5 active:opacity-60 disabled:opacity-50"
              >
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`More sign-in options`}
                </Text>
                <SymbolView
                  name="chevron.right"
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                  weight="semibold"
                />
              </Pressable>
            </>
          ) : step.kind === "email_code" || step.kind === "second_factor" ? (
            <View collapsable={false} className="gap-3">
              <View className="gap-1">
                <Text className="font-t3-bold text-base text-foreground">
                  {step.kind === "second_factor" && step.strategy === "totp"
                    ? gt`Authenticator code`
                    : gt`Verification code`}
                </Text>
                <Text textRole="footnote" className="leading-normal text-foreground-muted">
                  {step.kind === "second_factor" && step.strategy === "totp"
                    ? gt`Enter the 6-digit code from your authenticator app.`
                    : step.kind === "second_factor" && step.strategy === "phone_code"
                      ? gt`Enter the verification code sent to your phone.`
                      : gt`Code sent to ${{ email: step.email }}.`}
                </Text>
              </View>
              <AppTextInput
                value={code}
                onChangeText={(value) => {
                  setCode(value);
                  if (errorMessage) setErrorMessage(null);
                }}
                onFocus={() => setIsInputFocused(true)}
                onBlur={() => setIsInputFocused(false)}
                placeholder={gt`6-digit code`}
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                autoComplete="one-time-code"
                returnKeyType="done"
                editable={!busy}
                onSubmitEditing={() => void handleVerifyCode()}
                className={
                  isInputFocused
                    ? "min-h-12 rounded-[10px] border-foreground/45 px-3.5 py-2.5 text-[15px]"
                    : "min-h-12 rounded-[10px] px-3.5 py-2.5 text-[15px]"
                }
              />
              <AuthActionButton
                label={gt`Verify`}
                loading={isSubmitting}
                disabled={busy || code.trim().length === 0}
                onPress={() => void handleVerifyCode()}
              />
              <View className="flex-row flex-wrap items-center justify-between gap-2 pt-1">
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={resetToStart}
                  className="py-1.5 active:opacity-60 disabled:opacity-50"
                >
                  <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                    {gt`Change email`}
                  </Text>
                </Pressable>
                {step.kind === "email_code" && step.canUsePassword ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={switchToPassword}
                    className="py-1.5 active:opacity-60 disabled:opacity-50"
                  >
                    <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                      {gt`Use password`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : (
            <View collapsable={false} className="gap-3">
              <View className="gap-1">
                <Text className="font-t3-bold text-base text-foreground">{gt`Password`}</Text>
                <Text textRole="footnote" className="leading-normal text-foreground-muted">
                  {step.email}
                </Text>
              </View>
              <AppTextInput
                value={password}
                onChangeText={(value) => {
                  setPassword(value);
                  if (errorMessage) setErrorMessage(null);
                }}
                onFocus={() => setIsInputFocused(true)}
                onBlur={() => setIsInputFocused(false)}
                placeholder={gt`Password`}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                textContentType="password"
                autoComplete="password"
                returnKeyType="go"
                editable={!busy}
                onSubmitEditing={() => void handlePasswordSubmit()}
                className={
                  isInputFocused
                    ? "min-h-12 rounded-[10px] border-foreground/45 px-3.5 py-2.5 text-[15px]"
                    : "min-h-12 rounded-[10px] px-3.5 py-2.5 text-[15px]"
                }
              />
              <AuthActionButton
                label={gt`Sign in`}
                loading={isSubmitting}
                disabled={busy || password.length === 0}
                onPress={() => void handlePasswordSubmit()}
              />
              <View className="flex-row flex-wrap items-center justify-between gap-2 pt-1">
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={resetToStart}
                  className="py-1.5 active:opacity-60 disabled:opacity-50"
                >
                  <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                    {gt`Change email`}
                  </Text>
                </Pressable>
                {step.canUseEmailCode ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void switchToEmailCode()}
                    className="py-1.5 active:opacity-60 disabled:opacity-50"
                  >
                    <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                      {gt`Use email code`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          )}
        </View>
      </FitSheet>
    </>
  );
}

function SignedInAccountScreen(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const { signOut } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const environmentsState = useManagedRelayEnvironments();
  const hostRequests = useManagedRelayHostRequests();
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);

  const email = user?.primaryEmailAddress?.emailAddress ?? null;
  const displayName = user?.fullName?.trim() || user?.firstName?.trim() || email || gt`T3 Account`;
  const initials = userInitials(user?.fullName ?? user?.firstName, email);

  const handleSignOut = () => {
    if (isSigningOut) return;
    setIsSigningOut(true);
    void signOut().finally(() => {
      setIsSigningOut(false);
    });
  };

  return (
    <>
      <FitSheet
        header={null}
        showsVerticalScrollIndicator={false}
        contentContainerClassName="px-5 pt-5"
        refreshControl={
          <RefreshControl
            refreshing={environmentsState.isPending && environmentsState.data !== null}
            onRefresh={() => {
              environmentsState.refresh();
              hostRequests.refresh();
            }}
          />
        }
      >
        <View collapsable={false} className="w-full max-w-[520px] gap-5 self-center">
          <View collapsable={false} className="flex-row items-center gap-3">
            {user?.hasImage && user.imageUrl ? (
              <View className="rounded-full border border-border/70 p-px">
                <Image
                  source={{ uri: user.imageUrl }}
                  accessibilityIgnoresInvertColors
                  style={{ width: 42, height: 42, borderRadius: 21 }}
                />
              </View>
            ) : (
              <View className="size-11 items-center justify-center rounded-full border border-border bg-card">
                <Text className="font-t3-bold text-sm text-foreground">{initials}</Text>
              </View>
            )}
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
                {displayName}
              </Text>
              {email && email !== displayName ? (
                <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                  {email}
                </Text>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Edit profile`}
              onPress={() => setShowProfileModal(true)}
              className="min-h-8 items-center justify-center rounded-[9px] border border-border bg-card px-3 py-1 active:bg-subtle-strong"
            >
              <Text textRole="footnote" className="font-t3-medium text-foreground">
                {gt`Edit`}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close`}
              onPress={props.onClose}
              className="size-9 items-center justify-center rounded-full active:bg-subtle-strong"
            >
              <SymbolView
                name="xmark"
                size={16}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>
          </View>

          <View className="h-px bg-border/60" />

          <HostRequestsSection />

          <T3ConnectServersSection environmentsState={environmentsState} />

          <View className="h-px bg-border/60" />

          <View collapsable={false}>
            <Text textRole="footnote" className="mb-1 font-t3-medium text-foreground-muted">
              {gt`Account & security`}
            </Text>
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={gt`Manage security & logins`}
              onPress={() => setShowProfileModal(true)}
              android_ripple={{ color: rippleStyle.backgroundColor }}
              unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
            >
              <View className="min-h-13.5 flex-row items-center gap-3 py-3">
                <SymbolView
                  name="person.fill.checkmark"
                  size={18}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="font-t3-medium text-[15px] text-foreground">
                    {gt`Manage security & logins`}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted">
                    <T>Passkeys, logins, and sessions</T>
                  </Text>
                </View>
                <SymbolView
                  name="chevron.right"
                  size={14}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                  weight="semibold"
                />
              </View>
            </RowPressable>
            <View className="h-px bg-border/60" />
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={gt`Sign out`}
              accessibilityState={{ disabled: isSigningOut, busy: isSigningOut }}
              disabled={isSigningOut}
              onPress={handleSignOut}
              android_ripple={{ color: rippleStyle.backgroundColor }}
              unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
            >
              <View className="min-h-12.5 flex-row items-center gap-3 py-3">
                <SymbolView
                  name="arrow.right"
                  size={17}
                  tintColorClassName="accent-danger-foreground"
                  type="monochrome"
                />
                <Text className="min-w-0 flex-1 font-t3-medium text-[15px] text-danger-foreground">
                  {gt`Sign out`}
                </Text>
                {isSigningOut ? (
                  <AppActivityIndicator colorClassName="accent-danger-foreground" size="small" />
                ) : null}
              </View>
            </RowPressable>
          </View>
        </View>
      </FitSheet>

      <Modal
        visible={showProfileModal}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setShowProfileModal(false)}
      >
        <View collapsable={false} className="flex-1 bg-clerk-page">
          <UserProfileView isDismissible onDismiss={() => setShowProfileModal(false)} />
        </View>
      </Modal>
    </>
  );
}

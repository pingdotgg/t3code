import { isClerkAPIResponseError, useClerk, useSSO } from "@clerk/expo";
import { readClerkLastAuthenticationStrategy } from "@t3tools/client-runtime/relay";
import * as Application from "expo-application";
import { T, useGT } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";

import { SignInProviderIcon } from "../../components/SignInProviderIcon";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { beginPhoneSetupAuth, endPhoneSetupAuth } from "./connectOnboarding";
import {
  type ConnectSignInProvider,
  connectSignInRedirectUrl,
  readEnabledOAuthStrategies,
  resolveConnectSignInOutcome,
  resolveConnectSignInProviders,
} from "./connectSignIn";

type SsoResult = Awaited<ReturnType<ReturnType<typeof useSSO>["startSSOFlow"]>>;

type SignInState =
  | { readonly kind: "idle"; readonly error: string | null }
  | { readonly kind: "pending"; readonly provider: ConnectSignInProvider }
  | {
      readonly kind: "no-account";
      readonly provider: ConnectSignInProvider;
      readonly email: string | null;
      readonly creating: boolean;
      readonly error: string | null;
    };

/**
 * One button per sign-in provider, each opening the system sign-in sheet in one tap. Email,
 * passkeys and second factors go to the full sign-in screen through `onOpenFullSignIn`.
 */
export function ConnectSignInButtons(props: {
  readonly onOpenFullSignIn: () => void;
  readonly onOpenLegal: () => void;
}) {
  const gt = useGT();
  const clerk = useClerk();
  const { startSSOFlow } = useSSO();
  const [state, setState] = useState<SignInState>({ kind: "idle", error: null });
  // The sign-up Clerk prepared for an identity with no account, kept to finish it on request.
  const pendingSignUp = useRef<SsoResult | null>(null);
  const fallbackError = gt`Sign-in did not finish. Try again.`;

  const lastUsedStrategy = readClerkLastAuthenticationStrategy(clerk);
  const providers = resolveConnectSignInProviders({
    platform: Platform.OS,
    enabledStrategies: readEnabledOAuthStrategies(clerk),
    lastUsedStrategy,
  });
  const busy = state.kind === "pending" || (state.kind === "no-account" && state.creating);

  const startProvider = async (provider: ConnectSignInProvider) => {
    if (busy) return;
    setState({ kind: "pending", provider });
    // This screen shows the computers itself, so the separate setup sheet must not also open.
    beginPhoneSetupAuth();
    const attempt = await attemptProviderSignIn(startSSOFlow, provider);
    if (attempt.kind !== "signed-in") endPhoneSetupAuth();
    if (attempt.kind === "no-account") {
      pendingSignUp.current = attempt.result;
      setState({
        kind: "no-account",
        provider,
        email: attempt.email,
        creating: false,
        error: null,
      });
      return;
    }
    setState({
      kind: "idle",
      error: attempt.kind === "failed" ? (attempt.message ?? fallbackError) : null,
    });
    if (attempt.kind === "needs-full-sign-in") props.onOpenFullSignIn();
  };

  const createAccount = async () => {
    const pending = pendingSignUp.current;
    if (state.kind !== "no-account" || state.creating || pending === null) return;
    setState({ ...state, creating: true, error: null });
    beginPhoneSetupAuth();
    const attempt = await attemptAccountCreation(pending);
    if (attempt.kind !== "signed-in") endPhoneSetupAuth();
    if (attempt.kind === "failed") {
      setState({ ...state, creating: false, error: attempt.message ?? fallbackError });
      return;
    }
    setState({ kind: "idle", error: null });
    if (attempt.kind === "needs-full-sign-in") props.onOpenFullSignIn();
  };

  if (state.kind === "no-account") {
    return (
      <View collapsable={false} className="w-full gap-4">
        <View className="gap-1.5">
          <Text textRole="headline" className="text-center font-t3-bold text-foreground">
            {state.email
              ? gt`No T3 account for ${{ email: state.email }}`
              : gt`No T3 account for this ${{ provider: state.provider.name }} login`}
          </Text>
          <Text className="text-center text-sm leading-normal text-foreground-muted">
            <T>To find your computer, sign in the same way you did on it.</T>
          </Text>
        </View>
        {state.error ? <SignInError message={state.error} /> : null}
        <View className="gap-2">
          <Button
            tone="contrast"
            fullWidth
            disabled={state.creating}
            label={gt`Try another way`}
            onPress={() => setState({ kind: "idle", error: null })}
          />
          <Button
            tone="text"
            fullWidth
            loading={state.creating}
            label={gt`Create a new account`}
            onPress={() => void createAccount()}
          />
        </View>
        <Text className="text-center text-xs leading-normal text-foreground-muted">
          <T>
            A new account means you accept the{" "}
            <Text className="text-xs text-primary-text" onPress={props.onOpenLegal}>
              terms and privacy policy
            </Text>
            .
          </T>
        </Text>
      </View>
    );
  }

  if (providers.length === 0) {
    return (
      <Button
        tone="contrast"
        fullWidth
        label={gt`Sign in to ${{ product: "T3 Connect" }}`}
        onPress={props.onOpenFullSignIn}
      />
    );
  }

  return (
    <View collapsable={false} className="w-full gap-2.5">
      {providers.map((provider) => (
        <SignInMethodButton
          key={provider.strategy}
          label={gt`Continue with ${{ provider: provider.name }}`}
          icon={<SignInProviderIcon provider={provider.strategy} size={20} />}
          lastUsed={provider.strategy === lastUsedStrategy}
          loading={state.kind === "pending" && state.provider.strategy === provider.strategy}
          disabled={busy}
          onPress={() => void startProvider(provider)}
        />
      ))}
      <SignInMethodButton
        label={gt`Continue with email`}
        icon={<SymbolView name="envelope" size={20} tintColorClassName="accent-foreground" />}
        lastUsed={lastUsedStrategy !== null && lastUsedStrategy.startsWith("email_")}
        loading={false}
        disabled={busy}
        onPress={props.onOpenFullSignIn}
      />
      {state.kind === "idle" && state.error ? <SignInError message={state.error} /> : null}
    </View>
  );
}

function SignInMethodButton(props: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly lastUsed: boolean;
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.lastUsed ? gt`Last used on this phone` : undefined}
      accessibilityState={{ disabled: props.disabled, busy: props.loading }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      className={cn(
        "min-h-[52px] flex-row items-center gap-3 rounded-2xl bg-grouped-card px-4 active:opacity-70",
        props.disabled && !props.loading && "opacity-50",
      )}
    >
      <View className="h-6 w-6 items-center justify-center">
        {props.loading ? <AppActivityIndicator colorClassName="accent-icon-muted" /> : props.icon}
      </View>
      <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground" numberOfLines={1}>
        {props.label}
      </Text>
      {props.lastUsed ? (
        <Text className="text-xs text-foreground-muted">
          <T context="label on the sign-in method this phone used last">Last used</T>
        </Text>
      ) : null}
    </Pressable>
  );
}

function SignInError({ message }: { readonly message: string }) {
  return (
    <Text accessibilityRole="alert" className="px-1 text-center text-sm text-danger-foreground">
      {message}
    </Text>
  );
}

type SignInAttempt =
  | { readonly kind: "signed-in" | "cancelled" | "needs-full-sign-in" }
  | { readonly kind: "no-account"; readonly email: string | null; readonly result: SsoResult }
  | { readonly kind: "failed"; readonly message: string | null };

// The two attempts live outside the component: React Compiler skips a component whose
// try/catch holds a conditional.
async function attemptProviderSignIn(
  startSSOFlow: ReturnType<typeof useSSO>["startSSOFlow"],
  provider: ConnectSignInProvider,
): Promise<SignInAttempt> {
  try {
    const result = await startSSOFlow({
      strategy: provider.strategy,
      redirectUrl: connectSignInRedirectUrl(Application.applicationId ?? ""),
    });
    const outcome = resolveConnectSignInOutcome({
      createdSessionId: result.createdSessionId,
      authSessionResultType: result.authSessionResult?.type ?? null,
      signUp: result.signUp,
    });
    if (outcome.kind === "signed-in") await result.setActive?.({ session: outcome.sessionId });
    return outcome.kind === "no-account" ? { ...outcome, result } : { kind: outcome.kind };
  } catch (error) {
    return { kind: "failed", message: clerkErrorMessage(error) };
  }
}

/** Finishes the sign-up Clerk prepared, which only waits for the terms to be accepted. */
async function attemptAccountCreation(
  pending: SsoResult,
): Promise<Exclude<SignInAttempt, { readonly kind: "no-account" }>> {
  try {
    const signUp = await pending.signUp?.update({ legalAccepted: true });
    if (!signUp?.createdSessionId) return { kind: "needs-full-sign-in" };
    await pending.setActive?.({ session: signUp.createdSessionId });
    return { kind: "signed-in" };
  } catch (error) {
    return { kind: "failed", message: clerkErrorMessage(error) };
  }
}

function clerkErrorMessage(error: unknown): string | null {
  if (!isClerkAPIResponseError(error)) return null;
  const first = error.errors[0];
  return first?.longMessage ?? first?.message ?? null;
}

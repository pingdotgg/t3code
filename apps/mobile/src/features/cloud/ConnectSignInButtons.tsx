import { isClerkAPIResponseError, useClerk, useSSO } from "@clerk/expo";
import { useSignInWithApple } from "@clerk/expo/apple";
import {
  readClerkLastAuthenticationStrategy,
  readClerkSignUpId,
} from "@t3tools/client-runtime/relay";
import * as Application from "expo-application";
import { T, useGT } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";

import { SignInProviderIcon } from "../../components/SignInProviderIcon";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { beginPhoneSetupAuth, endPhoneSetupAuth } from "./connectOnboarding";
import {
  type ConnectSignInProvider,
  connectSignInRedirectUrl,
  readEnabledOAuthStrategies,
  resolveConnectSignInOutcome,
  resolveConnectSignInProviders,
} from "./connectSignIn";

type StartSSOFlow = ReturnType<typeof useSSO>["startSSOFlow"];
type StartAppleFlow = ReturnType<typeof useSignInWithApple>["startAppleAuthenticationFlow"];
/** What either flow leaves behind: the session it made, or the sign-up Clerk prepared. */
type ProviderFlowResult = Pick<
  Awaited<ReturnType<StartSSOFlow>>,
  "createdSessionId" | "setActive" | "signUp"
>;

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
 * The sign-in step: what to sign in with, then one button per provider, each opening the system
 * sign-in sheet in one tap. Email, passkeys and second factors go to Clerk's sign-in screen
 * through `onOpenFullSignIn`.
 */
export function ConnectSignInButtons(props: {
  /** `landing` is the first-run screen, which leads with a large headline. */
  readonly variant: "landing" | "embedded";
  readonly onOpenFullSignIn: () => void;
  readonly onOpenLegal: () => void;
}) {
  const gt = useGT();
  const clerk = useClerk();
  const { startSSOFlow } = useSSO();
  const { startAppleAuthenticationFlow } = useSignInWithApple();
  const [state, setState] = useState<SignInState>({ kind: "idle", error: null });
  // The sign-up Clerk prepared for an identity with no account, kept to finish it on request.
  const pendingSignUp = useRef<ProviderFlowResult | null>(null);
  const fallbackError = gt`Sign-in did not finish. Try again.`;
  const appleUnavailableError = gt`Could not sign in with Apple. Check that this phone is signed in to an Apple Account in Settings, then try again.`;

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
    const attempt = await attemptProviderSignIn({
      provider,
      startSSOFlow,
      startAppleAuthenticationFlow,
      previousSignUpId: readClerkSignUpId(clerk),
    });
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
      error:
        attempt.kind === "failed"
          ? (attempt.message ?? fallbackError)
          : attempt.kind === "apple-unavailable"
            ? appleUnavailableError
            : null,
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

  const landing = props.variant === "landing";

  if (state.kind === "no-account") {
    return (
      <View collapsable={false} className="w-full gap-7">
        <View className="gap-2 px-1">
          <Text
            textRole={landing ? "display" : "headline"}
            className={cn("font-t3-bold text-foreground", landing && "tracking-[-0.6px]")}
          >
            {state.email
              ? gt`No T3 account for ${{ email: state.email }}`
              : gt`No T3 account for this ${{ provider: state.provider.name }} login`}
          </Text>
          <Text textRole="body" className="leading-normal text-foreground-muted">
            <T>To find your computer, sign in the same way you did on it.</T>
          </Text>
        </View>
        <View className="gap-2.5">
          <SignInMethodButton
            prominent
            label={gt`Try another way`}
            disabled={state.creating}
            onPress={() => setState({ kind: "idle", error: null })}
          />
          <SignInMethodButton
            label={gt`Create a new account`}
            loading={state.creating}
            disabled={state.creating}
            onPress={() => void createAccount()}
          />
          {state.error ? <SignInError message={state.error} /> : null}
          <Text className="px-1 pt-1 text-xs leading-normal text-foreground-muted">
            <T>
              A new account means you accept the{" "}
              <Text className="text-xs text-primary-text" onPress={props.onOpenLegal}>
                terms and privacy policy
              </Text>
              .
            </T>
          </Text>
        </View>
      </View>
    );
  }

  // The method this phone used last leads, else the first provider: one button stands out.
  // Clerk's sign-in screen takes the email and offers a saved passkey as it opens.
  const emailLeads =
    lastUsedStrategy !== null &&
    (lastUsedStrategy.startsWith("email_") || lastUsedStrategy === "passkey");
  const emailButton = (
    <SignInMethodButton
      label={gt`Continue with email or passkey`}
      icon={
        <SymbolView
          name="envelope"
          size={20}
          tintColorClassName={emailLeads ? "accent-screen" : "accent-foreground"}
        />
      }
      prominent={emailLeads}
      lastUsed={emailLeads}
      disabled={busy}
      onPress={props.onOpenFullSignIn}
    />
  );

  return (
    <View collapsable={false} className="w-full gap-7">
      {landing ? (
        <Text className="px-1 font-t3-bold text-[36px] leading-[40px] tracking-[-1px] text-foreground">
          <T>
            Sign in{" "}
            <Text className="font-t3-bold text-foreground-muted">
              with the account on your computer.
            </Text>
          </T>
        </Text>
      ) : (
        <Text textRole="body" className="px-1 leading-normal text-foreground-muted">
          <T>Use the same account as on your computer.</T>
        </Text>
      )}
      <View className="gap-2.5">
        {providers.length === 0 ? (
          <SignInMethodButton
            prominent
            label={gt`Sign in to ${{ product: "T3 Connect" }}`}
            onPress={props.onOpenFullSignIn}
          />
        ) : (
          <>
            {emailLeads ? emailButton : null}
            {providers.map((provider, index) => {
              const prominent = index === 0 && !emailLeads;
              return (
                <SignInMethodButton
                  key={provider.strategy}
                  label={gt`Continue with ${{ provider: provider.name }}`}
                  icon={
                    <SignInProviderIcon
                      provider={provider.strategy}
                      size={20}
                      tintColorClassName={prominent ? "accent-screen" : "accent-foreground"}
                    />
                  }
                  prominent={prominent}
                  lastUsed={provider.strategy === lastUsedStrategy}
                  loading={
                    state.kind === "pending" && state.provider.strategy === provider.strategy
                  }
                  disabled={busy}
                  onPress={() => void startProvider(provider)}
                />
              );
            })}
            {emailLeads ? null : emailButton}
          </>
        )}
        {state.kind === "idle" && state.error ? <SignInError message={state.error} /> : null}
      </View>
    </View>
  );
}

/**
 * A full-width capsule with its icon held at the leading edge and its label centered, so a
 * stack of them lines up whatever the label lengths.
 */
function SignInMethodButton(props: {
  readonly label: string;
  readonly icon?: ReactNode;
  /** The one high-contrast button of the stack. */
  readonly prominent?: boolean;
  readonly lastUsed?: boolean;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const prominent = props.prominent === true;
  const loading = props.loading === true;
  const disabled = props.disabled === true;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.lastUsed ? gt`Last used on this phone` : undefined}
      accessibilityState={{ disabled, busy: loading }}
      disabled={disabled}
      onPress={props.onPress}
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
          props.icon
        )}
      </View>
      <Text
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.8}
        className={cn("text-base font-t3-medium", prominent ? "text-screen" : "text-foreground")}
      >
        {props.label}
      </Text>
      {props.lastUsed ? (
        // On the top edge, clear of the label however long a translation makes it.
        <View className="absolute -top-2 right-5 rounded-full bg-grouped-card px-2 py-0.5">
          <Text className="text-3xs font-t3-medium text-foreground-muted">
            <T context="label on the sign-in method this phone used last">Last used</T>
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function SignInError({ message }: { readonly message: string }) {
  return (
    <Text accessibilityRole="alert" className="px-1 pt-1 text-sm text-danger-foreground">
      {message}
    </Text>
  );
}

type SignInAttempt =
  | { readonly kind: "signed-in" | "cancelled" | "needs-full-sign-in" | "apple-unavailable" }
  | {
      readonly kind: "no-account";
      readonly email: string | null;
      readonly result: ProviderFlowResult;
    }
  | { readonly kind: "failed"; readonly message: string | null };

/**
 * Apple signs in with the system sheet (Face ID, no web page), like Clerk's own sign-in view.
 * Returns null when the sheet cannot run, as on a phone with no Apple Account or a build
 * without the Apple entitlement.
 */
async function startNativeAppleFlow(
  startAppleAuthenticationFlow: StartAppleFlow,
  previousSignUpId: string | null,
): Promise<{ readonly result: ProviderFlowResult; readonly finished: boolean } | null> {
  try {
    const result = await startAppleAuthenticationFlow();
    // A closed sheet returns the client's earlier sign-up untouched, which may be from another
    // provider. Only a session or a new sign-up means Apple returned.
    const finished =
      result.createdSessionId !== null ||
      (result.signUp?.id != null && result.signUp.id !== previousSignUpId);
    return { result, finished };
  } catch (error) {
    if (isClerkAPIResponseError(error)) throw error;
    return null;
  }
}

// The attempts live outside the component: React Compiler skips a component whose
// try/catch holds a conditional.
async function attemptProviderSignIn(input: {
  readonly provider: ConnectSignInProvider;
  readonly startSSOFlow: StartSSOFlow;
  readonly startAppleAuthenticationFlow: StartAppleFlow;
  readonly previousSignUpId: string | null;
}): Promise<SignInAttempt> {
  const { provider } = input;
  try {
    const flow =
      provider.strategy === "oauth_apple"
        ? await startNativeAppleFlow(input.startAppleAuthenticationFlow, input.previousSignUpId)
        : await startWebFlow(input.startSSOFlow, provider);
    if (flow === null) return { kind: "apple-unavailable" };
    const { result, finished } = flow;
    const signUp = result.signUp;
    const outcome = resolveConnectSignInOutcome({
      createdSessionId: result.createdSessionId,
      finished,
      signUp: signUp
        ? {
            status: signUp.status,
            missingFields: signUp.missingFields,
            emailAddress: signUp.emailAddress,
            externalAccountStatus: signUp.verifications.externalAccount.status,
          }
        : null,
    });
    if (outcome.kind === "signed-in") await result.setActive?.({ session: outcome.sessionId });
    return outcome.kind === "no-account" ? { ...outcome, result } : { kind: outcome.kind };
  } catch (error) {
    return { kind: "failed", message: clerkErrorMessage(error) };
  }
}

async function startWebFlow(startSSOFlow: StartSSOFlow, provider: ConnectSignInProvider) {
  const result = await startSSOFlow({
    strategy: provider.strategy,
    redirectUrl: connectSignInRedirectUrl(Application.applicationId ?? ""),
  });
  return { result, finished: result.authSessionResult?.type === "success" };
}

/** Finishes the sign-up Clerk prepared, which only waits for the terms to be accepted. */
async function attemptAccountCreation(
  pending: ProviderFlowResult,
): Promise<Exclude<SignInAttempt, { readonly kind: "no-account" | "apple-unavailable" }>> {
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

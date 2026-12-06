import { isClerkAPIResponseError } from "@clerk/expo";
import type { useSignIn, useSignUp } from "@clerk/expo/legacy";
import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";

export type SupportedOAuthStrategy =
  | "oauth_apple"
  | "oauth_github"
  | "oauth_google"
  | "oauth_microsoft";

export type SecondFactorStrategy = "email_code" | "phone_code" | "totp";

export type EmailAuthStep =
  | { readonly kind: "start" }
  | {
      readonly kind: "email_code";
      readonly email: string;
      readonly canUsePassword: boolean;
      readonly mode: "sign_in" | "sign_up";
    }
  | {
      readonly kind: "password";
      readonly email: string;
      readonly canUseEmailCode: boolean;
      readonly emailAddressId: string | null;
    }
  | {
      readonly kind: "second_factor";
      readonly email: string;
      readonly strategy: SecondFactorStrategy;
    };

type ClerkSignIn = NonNullable<ReturnType<typeof useSignIn>["signIn"]>;
type ClerkSignUp = NonNullable<ReturnType<typeof useSignUp>["signUp"]>;
type ClerkSetActive = NonNullable<ReturnType<typeof useSignIn>["setActive"]>;

export function extractClerkErrorMessage(error: unknown, fallback: string): string {
  if (isClerkAPIResponseError(error)) {
    const first = error.errors[0];
    return first?.longMessage ?? first?.message ?? fallback;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

export async function prepareSecondFactorStep(
  signIn: ClerkSignIn,
  email: string,
): Promise<EmailAuthStep | null> {
  const factors = signIn.supportedSecondFactors ?? [];
  const emailFactor = factors.find((factor) => factor.strategy === "email_code");
  if (emailFactor && "emailAddressId" in emailFactor) {
    await signIn.prepareSecondFactor({
      strategy: "email_code",
      emailAddressId: emailFactor.emailAddressId,
    });
    return { kind: "second_factor", email, strategy: "email_code" };
  }
  const totpFactor = factors.find((factor) => factor.strategy === "totp");
  if (totpFactor) {
    return { kind: "second_factor", email, strategy: "totp" };
  }
  const phoneFactor = factors.find((factor) => factor.strategy === "phone_code");
  if (phoneFactor && "phoneNumberId" in phoneFactor) {
    await signIn.prepareSecondFactor({
      strategy: "phone_code",
      phoneNumberId: phoneFactor.phoneNumberId,
    });
    return { kind: "second_factor", email, strategy: "phone_code" };
  }
  return null;
}

export type AuthFlowOutcome =
  | { readonly kind: "completed" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "fallback" }
  | { readonly kind: "step"; readonly step: EmailAuthStep }
  | { readonly kind: "error"; readonly error: unknown; readonly phase: string };

export async function runOAuthSignInFlow(params: {
  readonly signIn: ClerkSignIn;
  readonly signUp: ClerkSignUp;
  readonly setActive: ClerkSetActive;
  readonly strategy: SupportedOAuthStrategy;
}): Promise<AuthFlowOutcome> {
  try {
    const redirectUrl = Linking.createURL("sso-callback");
    await params.signIn.create({ strategy: params.strategy, redirectUrl });
    const redirect = params.signIn.firstFactorVerification?.externalVerificationRedirectURL;
    if (!redirect) return { kind: "error", error: null, phase: "missing_redirect" };

    const sessionResult = await WebBrowser.openAuthSessionAsync(redirect.toString(), redirectUrl);
    if (sessionResult.type !== "success" || !sessionResult.url) return { kind: "cancelled" };

    const rotatingTokenNonce =
      new URL(sessionResult.url).searchParams.get("rotating_token_nonce") ?? "";
    await params.signIn.reload({ rotatingTokenNonce });

    if (params.signIn.firstFactorVerification?.status === "transferable") {
      const created = await params.signUp.create({ transfer: true });
      if (created.createdSessionId) {
        await params.setActive({ session: created.createdSessionId });
        return { kind: "completed" };
      }
      return { kind: "fallback" };
    }
    if (params.signIn.createdSessionId) {
      await params.setActive({ session: params.signIn.createdSessionId });
      return { kind: "completed" };
    }
    if (params.signIn.status === "needs_second_factor") {
      const nextStep = await prepareSecondFactorStep(params.signIn, params.signIn.identifier ?? "");
      return nextStep ? { kind: "step", step: nextStep } : { kind: "fallback" };
    }
    return { kind: "fallback" };
  } catch (error) {
    return { kind: "error", error, phase: "oauth" };
  }
}

export async function runEmailStartFlow(params: {
  readonly signIn: ClerkSignIn;
  readonly signUp: ClerkSignUp;
  readonly email: string;
}): Promise<AuthFlowOutcome> {
  try {
    const attempt = await params.signIn.create({ identifier: params.email });
    const firstFactors = attempt.supportedFirstFactors ?? [];
    const emailCodeFactor = firstFactors.find((factor) => factor.strategy === "email_code");
    const hasPasswordFactor = firstFactors.some((factor) => factor.strategy === "password");

    if (emailCodeFactor && "emailAddressId" in emailCodeFactor) {
      await params.signIn.prepareFirstFactor({
        strategy: "email_code",
        emailAddressId: emailCodeFactor.emailAddressId,
      });
      return {
        kind: "step",
        step: {
          kind: "email_code",
          email: params.email,
          canUsePassword: hasPasswordFactor,
          mode: "sign_in",
        },
      };
    }
    if (hasPasswordFactor) {
      return {
        kind: "step",
        step: {
          kind: "password",
          email: params.email,
          canUseEmailCode: false,
          emailAddressId: null,
        },
      };
    }
    return { kind: "fallback" };
  } catch (error) {
    const isNotFound =
      isClerkAPIResponseError(error) &&
      error.errors.some((entry) => entry.code === "form_identifier_not_found");
    if (isNotFound) {
      try {
        await params.signUp.create({ emailAddress: params.email });
        await params.signUp.prepareEmailAddressVerification({ strategy: "email_code" });
        return {
          kind: "step",
          step: {
            kind: "email_code",
            email: params.email,
            canUsePassword: false,
            mode: "sign_up",
          },
        };
      } catch (signUpError) {
        return { kind: "error", error: signUpError, phase: "sign_up" };
      }
    }
    return { kind: "error", error, phase: "email_start" };
  }
}

export async function runVerifyCodeFlow(params: {
  readonly signIn: ClerkSignIn;
  readonly signUp: ClerkSignUp;
  readonly setActive: ClerkSetActive;
  readonly step: Extract<EmailAuthStep, { readonly kind: "email_code" | "second_factor" }>;
  readonly code: string;
}): Promise<AuthFlowOutcome> {
  try {
    if (params.step.kind === "email_code" && params.step.mode === "sign_up") {
      const result = await params.signUp.attemptEmailAddressVerification({ code: params.code });
      if (result.status === "complete" && result.createdSessionId) {
        await params.setActive({ session: result.createdSessionId });
        return { kind: "completed" };
      }
      if (result.status === "missing_requirements") {
        return { kind: "fallback" };
      }
      return { kind: "error", error: null, phase: "incomplete" };
    }

    const result =
      params.step.kind === "second_factor"
        ? await params.signIn.attemptSecondFactor({
            strategy: params.step.strategy,
            code: params.code,
          })
        : await params.signIn.attemptFirstFactor({ strategy: "email_code", code: params.code });

    if (result.status === "complete" && result.createdSessionId) {
      await params.setActive({ session: result.createdSessionId });
      return { kind: "completed" };
    }
    if (result.status === "needs_second_factor") {
      const nextStep = await prepareSecondFactorStep(params.signIn, params.step.email);
      return nextStep ? { kind: "step", step: nextStep } : { kind: "fallback" };
    }
    return { kind: "error", error: null, phase: "incomplete" };
  } catch (error) {
    return { kind: "error", error, phase: "verify_code" };
  }
}

export async function runPasswordSignInFlow(params: {
  readonly signIn: ClerkSignIn;
  readonly setActive: ClerkSetActive;
  readonly email: string;
  readonly password: string;
}): Promise<AuthFlowOutcome> {
  try {
    const result = await params.signIn.attemptFirstFactor({
      strategy: "password",
      password: params.password,
    });
    if (result.status === "complete" && result.createdSessionId) {
      await params.setActive({ session: result.createdSessionId });
      return { kind: "completed" };
    }
    if (result.status === "needs_second_factor") {
      const nextStep = await prepareSecondFactorStep(params.signIn, params.email);
      return nextStep ? { kind: "step", step: nextStep } : { kind: "fallback" };
    }
    return { kind: "error", error: null, phase: "incomplete" };
  } catch (error) {
    return { kind: "error", error, phase: "password" };
  }
}

export async function runPrepareEmailCodeFlow(params: {
  readonly signIn: ClerkSignIn;
  readonly email: string;
  readonly emailAddressId: string;
}): Promise<AuthFlowOutcome> {
  try {
    await params.signIn.prepareFirstFactor({
      strategy: "email_code",
      emailAddressId: params.emailAddressId,
    });
    return {
      kind: "step",
      step: {
        kind: "email_code",
        email: params.email,
        canUsePassword: true,
        mode: "sign_in",
      },
    };
  } catch (error) {
    return { kind: "error", error, phase: "prepare_code" };
  }
}

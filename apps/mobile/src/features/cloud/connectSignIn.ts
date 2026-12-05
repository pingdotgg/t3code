/** Sign-in methods the app draws its own button for, in the order shown. */
export const CONNECT_SIGN_IN_PROVIDERS = [
  { strategy: "oauth_github", name: "GitHub" },
  { strategy: "oauth_google", name: "Google" },
  { strategy: "oauth_apple", name: "Apple" },
  { strategy: "oauth_microsoft", name: "Microsoft" },
] as const;

export type ConnectSignInProvider = (typeof CONNECT_SIGN_IN_PROVIDERS)[number];
export type ConnectSignInStrategy = ConnectSignInProvider["strategy"];

/**
 * The providers to offer. A Clerk instance that reports its enabled providers limits the list,
 * and the method last used on this phone goes first.
 *
 * Only iOS offers any: its build registers the bundle identifier as a URL scheme, so the sign-in
 * sheet can return to the app. Android registers no such scheme, and signs in on the full screen.
 */
export function resolveConnectSignInProviders(input: {
  readonly platform: string;
  readonly enabledStrategies: ReadonlyArray<string> | null;
  readonly lastUsedStrategy: string | null;
}): ReadonlyArray<ConnectSignInProvider> {
  const { enabledStrategies, lastUsedStrategy } = input;
  if (input.platform !== "ios") return [];
  const offered =
    enabledStrategies === null
      ? CONNECT_SIGN_IN_PROVIDERS
      : CONNECT_SIGN_IN_PROVIDERS.filter((provider) =>
          enabledStrategies.includes(provider.strategy),
        );
  // Hermes lacks toSorted.
  return [
    ...offered.filter((provider) => provider.strategy === lastUsedStrategy),
    ...offered.filter((provider) => provider.strategy !== lastUsedStrategy),
  ];
}

/**
 * Clerk allows this callback for each registered native app, and its native SDK uses the same
 * one. Any other URL fails with "does not match an authorized redirect URI".
 */
export function connectSignInRedirectUrl(applicationId: string): string {
  return `${applicationId}://callback`;
}

/**
 * clerk-js keeps the instance settings on this field, outside its public types. Returns null
 * when they are not loaded yet, so callers show every provider instead of none.
 */
export function readEnabledOAuthStrategies(clerk: object | null): ReadonlyArray<string> | null {
  const environment: unknown =
    clerk !== null && "__unstable__environment" in clerk ? clerk.__unstable__environment : null;
  if (typeof environment !== "object" || environment === null) return null;
  const userSettings: unknown = "userSettings" in environment ? environment.userSettings : null;
  if (typeof userSettings !== "object" || userSettings === null) return null;
  const strategies: unknown =
    "authenticatableSocialStrategies" in userSettings
      ? userSettings.authenticatableSocialStrategies
      : null;
  return Array.isArray(strategies)
    ? strategies.filter((strategy) => typeof strategy === "string")
    : null;
}

export type ConnectSignInOutcome =
  | { readonly kind: "signed-in"; readonly sessionId: string }
  | { readonly kind: "cancelled" }
  /** No account has this identity. Creating one only needs the terms accepted. */
  | { readonly kind: "no-account"; readonly email: string | null }
  /** A second factor or a missing field: the full sign-in screen handles it. */
  | { readonly kind: "needs-full-sign-in" };

/** Reads what a Clerk sign-in attempt with a provider means for the sign-in buttons. */
export function resolveConnectSignInOutcome(result: {
  readonly createdSessionId: string | null;
  /** False when the person closed the provider's sheet before it returned. */
  readonly finished: boolean;
  readonly signUp:
    | {
        readonly status: string | null;
        readonly missingFields: ReadonlyArray<string>;
        readonly emailAddress: string | null;
        /** "transferable" means the identity already has an account, so this is not a sign-up. */
        readonly externalAccountStatus: string | null;
      }
    | null
    | undefined;
}): ConnectSignInOutcome {
  if (result.createdSessionId) return { kind: "signed-in", sessionId: result.createdSessionId };
  if (!result.finished) return { kind: "cancelled" };
  const signUp = result.signUp;
  if (
    signUp?.status === "missing_requirements" &&
    signUp.externalAccountStatus !== "transferable" &&
    signUp.missingFields.every((field) => field === "legal_accepted")
  ) {
    return { kind: "no-account", email: signUp.emailAddress };
  }
  return { kind: "needs-full-sign-in" };
}

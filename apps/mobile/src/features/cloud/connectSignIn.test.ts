import { expect, it } from "vite-plus/test";

import {
  connectSignInRedirectUrl,
  readEnabledOAuthStrategies,
  resolveConnectSignInOutcome,
  resolveConnectSignInProviders,
} from "./connectSignIn";

const strategies = (
  input: Omit<Parameters<typeof resolveConnectSignInProviders>[0], "platform">,
  platform = "ios",
) => resolveConnectSignInProviders({ ...input, platform }).map((provider) => provider.strategy);

it("offers every provider until the Clerk instance reports its own", () => {
  expect(strategies({ enabledStrategies: null, lastUsedStrategy: null })).toEqual([
    "oauth_github",
    "oauth_google",
    "oauth_apple",
    "oauth_microsoft",
  ]);
  expect(
    strategies({
      enabledStrategies: ["oauth_google", "oauth_discord", "oauth_github"],
      lastUsedStrategy: null,
    }),
  ).toEqual(["oauth_github", "oauth_google"]);
});

it("puts the method last used on this phone first", () => {
  expect(strategies({ enabledStrategies: null, lastUsedStrategy: "oauth_apple" })).toEqual([
    "oauth_apple",
    "oauth_github",
    "oauth_google",
    "oauth_microsoft",
  ]);
  expect(strategies({ enabledStrategies: null, lastUsedStrategy: "email_code" })[0]).toBe(
    "oauth_github",
  );
});

it("offers no provider button on Android, which cannot return from the sign-in sheet", () => {
  expect(strategies({ enabledStrategies: null, lastUsedStrategy: null }, "android")).toEqual([]);
});

it("reads enabled providers from the Clerk instance settings", () => {
  expect(readEnabledOAuthStrategies(null)).toBeNull();
  expect(readEnabledOAuthStrategies({})).toBeNull();
  expect(
    readEnabledOAuthStrategies({
      __unstable__environment: {
        userSettings: { authenticatableSocialStrategies: ["oauth_github", 4] },
      },
    }),
  ).toEqual(["oauth_github"]);
});

it("uses the callback Clerk registers for the native app", () => {
  expect(connectSignInRedirectUrl("com.t3tools.t3code")).toBe("com.t3tools.t3code://callback");
});

it("tells a missing account apart from a cancelled or unfinished sign-in", () => {
  const signUp = {
    status: null,
    missingFields: [],
    emailAddress: null,
    externalAccountStatus: null,
  };
  const newAccount = {
    status: "missing_requirements",
    missingFields: ["legal_accepted"],
    emailAddress: "theo@example.com",
    externalAccountStatus: "verified",
  };
  expect(
    resolveConnectSignInOutcome({ createdSessionId: "sess_1", finished: true, signUp }),
  ).toEqual({ kind: "signed-in", sessionId: "sess_1" });
  expect(
    resolveConnectSignInOutcome({ createdSessionId: null, finished: false, signUp: newAccount }),
  ).toEqual({ kind: "cancelled" });
  expect(
    resolveConnectSignInOutcome({ createdSessionId: null, finished: true, signUp: newAccount }),
  ).toEqual({ kind: "no-account", email: "theo@example.com" });
  // The identity has an account that still needs a step, such as a second factor.
  expect(
    resolveConnectSignInOutcome({
      createdSessionId: null,
      finished: true,
      signUp: { ...newAccount, externalAccountStatus: "transferable" },
    }),
  ).toEqual({ kind: "needs-full-sign-in" });
  expect(
    resolveConnectSignInOutcome({
      createdSessionId: null,
      finished: true,
      signUp: { ...newAccount, missingFields: ["legal_accepted", "username"] },
    }),
  ).toEqual({ kind: "needs-full-sign-in" });
  expect(resolveConnectSignInOutcome({ createdSessionId: null, finished: true, signUp })).toEqual({
    kind: "needs-full-sign-in",
  });
});

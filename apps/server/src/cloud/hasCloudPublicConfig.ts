import { envWithLegacyFallback } from "@t2code/shared/legacyEnv";
import { normalizeSecureRelayUrl } from "@t2code/shared/relayUrl";

declare const __T2CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T2CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __T2CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: string | undefined;

export function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

export const buildTimeRelayUrl =
  typeof __T2CODE_BUILD_RELAY_URL__ === "undefined"
    ? ""
    : (normalizeSecureRelayUrl(__T2CODE_BUILD_RELAY_URL__) ?? "");

export const buildTimeClerkPublishableKey = readBuildTimeValue(
  typeof __T2CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T2CODE_BUILD_CLERK_PUBLISHABLE_KEY__,
);

export const buildTimeClerkCliOAuthClientId = readBuildTimeValue(
  typeof __T2CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__ === "undefined"
    ? undefined
    : __T2CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__,
);

export const hasCloudPublicConfig = Boolean(
  (normalizeSecureRelayUrl(process.env.T2CODE_RELAY_URL ?? "") ?? buildTimeRelayUrl) &&
  (envWithLegacyFallback(process.env, "T2CODE_CLERK_PUBLISHABLE_KEY")?.trim() ||
    buildTimeClerkPublishableKey) &&
  (envWithLegacyFallback(process.env, "T2CODE_CLERK_CLI_OAUTH_CLIENT_ID")?.trim() ||
    buildTimeClerkCliOAuthClientId),
);

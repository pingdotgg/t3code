import { DEFAULT_OPENCONNECT_RELAY_URL, resolveConfiguredRelayUrl } from "@t3tools/shared/relayUrl";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;

export const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? DEFAULT_OPENCONNECT_RELAY_URL
    : (resolveConfiguredRelayUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");

export function resolveHasCloudPublicConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallbackRelayUrl = buildTimeRelayUrl,
): boolean {
  const configured =
    env.MNCODE_RELAY_URL?.trim() ||
    env.OPENCONNECT_RELAY_URL?.trim() ||
    env.T3CODE_RELAY_URL?.trim() ||
    undefined;
  return resolveConfiguredRelayUrl(configured, fallbackRelayUrl || null) !== null;
}

export const hasCloudPublicConfig = resolveHasCloudPublicConfig();

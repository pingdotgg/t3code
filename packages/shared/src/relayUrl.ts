export const DEFAULT_OPENCONNECT_RELAY_URL = "https://relay.mvneves.dev";

const DISABLED_RELAY_URL_VALUES = new Set(["none", "disabled", "off"]);

export function normalizeSecureRelayUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (
      url.protocol !== "https:" ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      !/^\/+$/u.test(url.pathname)
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function isSecureRelayUrl(value: string): boolean {
  return normalizeSecureRelayUrl(value) !== null;
}

export function resolveConfiguredRelayUrl(
  value: string | undefined,
  fallback: string | null = DEFAULT_OPENCONNECT_RELAY_URL,
): string | null {
  const trimmed = value?.trim();
  if (trimmed) {
    if (DISABLED_RELAY_URL_VALUES.has(trimmed.toLowerCase())) {
      return null;
    }
    return normalizeSecureRelayUrl(trimmed);
  }
  if (!fallback) {
    return null;
  }
  if (DISABLED_RELAY_URL_VALUES.has(fallback.trim().toLowerCase())) {
    return null;
  }
  return normalizeSecureRelayUrl(fallback);
}

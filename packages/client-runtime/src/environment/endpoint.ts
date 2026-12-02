import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "@t3tools/shared/advertisedEndpoint";

export * from "@t3tools/shared/advertisedEndpoint";

/** Use the normalized route path while retaining the original origin-only key for root routes. */
export function environmentAddressKey(httpBaseUrl: string): string {
  const url = new URL(normalizeHttpBaseUrl(httpBaseUrl));
  return `${url.origin}${url.pathname === "/" ? "" : url.pathname}`;
}

export const isScopedEnvironmentAddress = (httpBaseUrl: string): boolean =>
  !normalizeHttpBaseUrl(httpBaseUrl).endsWith("/");

export function environmentRpcSocketUrl(httpBaseUrl: string, wsBaseUrl: string): URL {
  // Legacy relay endpoints may specify their own socket URL, but a scoped gateway uses one route.
  const url = new URL(
    isScopedEnvironmentAddress(httpBaseUrl) ? deriveWsBaseUrl(httpBaseUrl) : wsBaseUrl,
  );
  if (url.pathname === "/") url.pathname = "/ws";
  return url;
}

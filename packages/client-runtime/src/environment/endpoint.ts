import { parseSshBridgeBaseUrl } from "@t3tools/contracts";

export * from "@t3tools/shared/advertisedEndpoint";

export const joinUrlPath = (baseUrl: string, relativePath: string): string => {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/u, "");
  const queryIndex = relativePath.indexOf("?");
  const hashIndex = relativePath.indexOf("#");
  const splitIndex =
    queryIndex === -1 ? hashIndex : hashIndex === -1 ? queryIndex : Math.min(queryIndex, hashIndex);
  const rawPath = splitIndex === -1 ? relativePath : relativePath.slice(0, splitIndex);
  const suffix = splitIndex === -1 ? "" : relativePath.slice(splitIndex);
  const cleanPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  url.pathname = basePath === "" || basePath === "/" ? cleanPath : `${basePath}${cleanPath}`;
  url.search = "";
  url.hash = "";
  if (suffix.length === 0) return url.toString();
  const suffixUrl = new URL(`http://placeholder.invalid/${suffix}`);
  url.search = suffixUrl.search;
  url.hash = suffixUrl.hash;
  return url.toString();
};

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string =>
  joinUrlPath(httpBaseUrl, pathname);

/**
 * Target URL used when signing a DPoP proof (`htu`) for an environment endpoint.
 * For bridged `/api/ssh-bridge/:bridgeId` routes, relay host A strips the bridge prefix and
 * forwards its own `Host` + `X-Forwarded-Proto` to B, so B verifies DPoP against `${origin}${pathname}`.
 */
export const environmentDpopTargetUrl = (httpBaseUrl: string, pathname: string): string => {
  const bridged = parseSshBridgeBaseUrl(httpBaseUrl);
  const effectiveBase = bridged !== null ? bridged.origin : httpBaseUrl;
  const url = new URL(effectiveBase);
  const cleanPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  url.pathname = cleanPath;
  url.search = "";
  url.hash = "";
  return url.toString();
};

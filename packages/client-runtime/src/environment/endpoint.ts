export * from "@t3tools/shared/advertisedEndpoint";

/** Normalized non-root base path prefix (e.g. `"/api/t4/proxy/env-1"`), or `""` for root URLs. */
export const environmentBasePathPrefix = (baseUrl: string): string => {
  const raw = new URL(baseUrl).pathname.replace(/\/+$/u, "");
  return raw === "" || raw === "/" ? "" : raw;
};

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  const prefix = environmentBasePathPrefix(httpBaseUrl);
  const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  url.pathname =
    prefix !== "" && !normalizedPath.startsWith(`${prefix}/`) && normalizedPath !== prefix
      ? `${prefix}${normalizedPath}`
      : normalizedPath;
  url.search = "";
  url.hash = "";
  return url.toString();
};

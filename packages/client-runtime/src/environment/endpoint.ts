export * from "@t3tools/shared/advertisedEndpoint";

/** The path an environment is served under, such as a Team Relay tunnel's; empty at a root. */
const basePath = (base: URL): string => base.pathname.replace(/\/+$/, "");

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = `${basePath(url)}${pathname}`;
  url.search = "";
  url.hash = "";
  return url.toString();
};

/** Resolves a URL the server sent: absolute as it is, or a root path under the environment's base. */
export const resolveEnvironmentUrl = (httpBaseUrl: string, url: string): URL => {
  const base = new URL(httpBaseUrl);
  const isRootPath = url.startsWith("/") && !url.startsWith("//");
  return new URL(isRootPath ? `${basePath(base)}${url}` : url, base);
};

import { readPlainHttpUrl } from "@t3tools/shared/url";

export * from "@t3tools/shared/advertisedEndpoint";

const PLAIN_PATHNAME = /^(?:\/(?!\.)[\w.-]+)+$/;

/** Resolve an environment route inside the base URL's optional path prefix. */
export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const plain = PLAIN_PATHNAME.test(pathname) ? readPlainHttpUrl(httpBaseUrl) : null;
  if (plain !== null && (httpBaseUrl === plain.origin || httpBaseUrl === `${plain.origin}/`)) {
    return `${plain.origin}${pathname}`;
  }
  const url = new URL(httpBaseUrl);
  const prefix = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  url.pathname = `${prefix}${pathname.replace(/^\/+/, "")}`;
  url.search = "";
  url.hash = "";
  return url.toString();
};

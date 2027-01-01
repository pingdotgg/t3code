import { readPlainHttpUrl } from "@t3tools/shared/url";

export * from "@t3tools/shared/advertisedEndpoint";

const PLAIN_PATHNAME = /^(?:\/(?!\.)[\w.-]+)+$/;

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const plain = PLAIN_PATHNAME.test(pathname) ? readPlainHttpUrl(httpBaseUrl) : null;
  if (plain !== null) return `${plain.origin}${pathname}`;
  const url = new URL(httpBaseUrl);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
};

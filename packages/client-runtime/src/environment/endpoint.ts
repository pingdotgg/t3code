import { environmentPathUrl } from "@t3tools/shared/advertisedEndpoint";

export * from "@t3tools/shared/advertisedEndpoint";

/** The URL of `pathname`, written from the environment's root, under `httpBaseUrl`'s base path. */
export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string =>
  environmentPathUrl(httpBaseUrl, pathname).toString();

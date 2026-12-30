import { builtInSecretProviderDefinitions } from "@dume/secret-provider-definitions/registry";

/** In the shared registry's order. */
export const BUILT_IN_SECRET_PROVIDER_DRIVER_LIST = [] as const;

export const secretProviderDefinitions = builtInSecretProviderDefinitions;

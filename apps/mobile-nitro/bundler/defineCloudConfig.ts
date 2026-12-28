import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/** Builds the cloud's address into the app, as apps/mobile's Expo config does. */
export default function defineCloudConfig() {
  const env = loadRepoEnv();
  const relayUrl = JSON.stringify(env.T3CODE_RELAY_URL ?? "");
  const hostedAppUrl = JSON.stringify(env.T3CODE_HOSTED_APP_URL ?? "");
  return {
    name: "t3-define-cloud-config",
    options: (options: BuildOptions) => ({
      ...options,
      transform: {
        ...options.transform,
        define: {
          ...options.transform?.define,
          __T3CODE_RELAY_URL__: relayUrl,
          __T3CODE_HOSTED_APP_URL__: hostedAppUrl,
        },
      },
    }),
  };
}

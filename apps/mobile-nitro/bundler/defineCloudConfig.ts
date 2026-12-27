import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/** Builds the cloud's address into the app, as apps/mobile's Expo config does. */
export default function defineCloudConfig() {
  const relayUrl = JSON.stringify(loadRepoEnv().T3CODE_RELAY_URL ?? "");
  return {
    name: "t3-define-cloud-config",
    options: (options: BuildOptions) => ({
      ...options,
      transform: {
        ...options.transform,
        define: { ...options.transform?.define, __T3CODE_RELAY_URL__: relayUrl },
      },
    }),
  };
}

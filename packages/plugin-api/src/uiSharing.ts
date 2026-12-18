// Keep React declarations off the provider sharing entry point: its Node consumers have no DOM lib.
import reactPackageJson from "react/package.json" with { type: "json" };

import { UI_PLUGIN_API_VERSION } from "./uiRelease.ts";

export const uiHostCompatibility = {
  hostApiVersion: UI_PLUGIN_API_VERSION,
  reactVersion: reactPackageJson.version,
} as const;

export const uiClientShareKeys = [
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "@t3tools/plugin-api/ui",
] as const;

export const uiShareConfig = (key: string) => ({
  singleton: true,
  strictVersion: true,
  requiredVersion:
    key === "react" || key.startsWith("react/")
      ? uiHostCompatibility.reactVersion
      : (false as const),
});

export const makeUiHostShares = (modules: Readonly<Record<string, object>>) =>
  Object.fromEntries(
    Object.entries(modules).map(([key, module]) => {
      const shareConfig = uiShareConfig(key);
      return [
        key,
        {
          version: shareConfig.requiredVersion || "0.0.0",
          lib: () => module,
          shareConfig,
        },
      ] as const;
    }),
  );
